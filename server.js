'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const aiFinder = require('./ai_finder');

let geminiHelper = null;
try {
  geminiHelper = require('./gemini-helper');
  if (typeof geminiHelper.loadEnv === 'function') {
    geminiHelper.loadEnv(path.join(__dirname, '.env'));
  }
} catch {
  geminiHelper = null;
}

const ROOT_DIR = __dirname;
const UPLOADS_DIR = path.join(ROOT_DIR, 'uploads');
const TEMP_DIR = path.join(ROOT_DIR, 'temp');
const OUTPUT_DIR = path.join(ROOT_DIR, 'output');
const META_DIR = path.join(ROOT_DIR, 'meta');
const FONTS_DIR = path.join(ROOT_DIR, 'fonts');
const ICON_DIR = path.join(ROOT_DIR, 'icon');
const DASHBOARD_PATH = path.join(ROOT_DIR, 'dashboard.html');
const ENGINE_PATH = path.join(ROOT_DIR, 'engine.py');

const PORT = Number(process.env.PORT) || 8787;
const HOST = '0.0.0.0';
const MAX_JSON_BYTES = 5 * 1024 * 1024;
const MAX_SCAN_SECONDS = aiFinder.getMaxScanSeconds(ROOT_DIR, process.env.MAX_SCAN_SECONDS);
const ALLOWED_EXT = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi', '.ts']);

for (const dir of [UPLOADS_DIR, TEMP_DIR, OUTPUT_DIR, META_DIR, FONTS_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

function runProbe(cmd, args, timeout = 8000) {
  try {
    const res = spawnSync(cmd, args, { encoding: 'utf8', timeout, windowsHide: true });
    return {
      ok: res.status === 0 && !res.error,
      stdout: (res.stdout || '').trim(),
      stderr: (res.stderr || '').trim(),
    };
  } catch {
    return { ok: false, stdout: '', stderr: '' };
  }
}

function parseYtdlpScore(verText) {
  const m = (verText || '').match(/(\d{4})[.\-](\d{2})[.\-](\d{2})/);
  if (!m) return 0;
  return Number(`${m[1]}${m[2]}${m[3]}`);
}

function detectTools() {
  const venvCandidates = [
    path.join(ROOT_DIR, 'venv', 'Scripts', 'python.exe'),
    path.join(ROOT_DIR, 'venv', 'bin', 'python'),
  ];
  let pythonCmd = null;
  let hasVenv = false;
  for (const cand of venvCandidates) {
    if (fs.existsSync(cand) && runProbe(cand, ['--version']).ok) {
      pythonCmd = cand;
      hasVenv = true;
      break;
    }
  }
  if (!pythonCmd) {
    for (const cand of ['python', 'python3']) {
      if (runProbe(cand, ['--version']).ok) {
        pythonCmd = cand;
        break;
      }
    }
  }

  const ytdlpCandidates = [
    { cmd: 'python', prefix: ['-m', 'yt_dlp'], label: 'python -m yt_dlp' },
    { cmd: 'yt-dlp', prefix: [], label: 'yt-dlp' },
    { cmd: 'python3', prefix: ['-m', 'yt_dlp'], label: 'python3 -m yt_dlp' },
  ];
  if (pythonCmd) {
    ytdlpCandidates.push({ cmd: pythonCmd, prefix: ['-m', 'yt_dlp'], label: 'venv python -m yt_dlp' });
  }

  let bestYtdlp = null;
  for (const cand of ytdlpCandidates) {
    const r = runProbe(cand.cmd, [...cand.prefix, '--version']);
    if (r.ok && r.stdout) {
      const score = parseYtdlpScore(r.stdout);
      if (!bestYtdlp || score > bestYtdlp.score) {
        bestYtdlp = { ...cand, version: r.stdout.split('\n')[0].trim(), score };
      }
    }
  }

  const ff = runProbe('ffmpeg', ['-version']);
  const ffVer = ff.ok ? (ff.stdout.split('\n')[0] || 'ok') : '';
  let libassOk = false;
  if (ff.ok) {
    const flt = runProbe('ffmpeg', ['-hide_banner', '-filters'], 10000);
    libassOk = /\bass\b/.test(flt.stdout);
  }
  const fp = runProbe('ffprobe', ['-version']);

  return {
    pythonCmd,
    hasVenv,
    ytdlp: bestYtdlp,
    ffmpegOk: ff.ok,
    ffmpegVersion: ffVer,
    libassOk,
    ffprobeOk: fp.ok,
  };
}

const TOOLS = detectTools();

function getLanUrls() {
  const urls = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      const isV4 = net.family === 'IPv4' || net.family === 4;
      if (isV4 && !net.internal) {
        urls.push(`http://${net.address}:${PORT}`);
      }
    }
  }
  return urls;
}

function listCustomFonts() {
  try {
    const templateFont = /^(?:PT_Serif-|Poppins-|ArchivoBlack-|BarlowCondensed-|CrimsonText-|DMSerifDisplay-)/i;
    const files = fs.readdirSync(FONTS_DIR).filter((f) => /\.(ttf|otf)$/i.test(f) && !templateFont.test(f));
    return files.map((file) => {
      const fullPath = path.join(FONTS_DIR, file);
      return { file, family: readFontFamily(fullPath) || file.replace(/\.(ttf|otf)$/i, '') };
    });
  } catch {
    return [];
  }
}

function readFontFamily(filePath) {
  try {
    const data = fs.readFileSync(filePath);
    if (data.length < 12) return '';
    const tableCount = data.readUInt16BE(4);
    let nameOffset = -1;
    let nameLength = 0;
    for (let i = 0; i < tableCount; i++) {
      const entry = 12 + i * 16;
      if (entry + 16 > data.length) return '';
      if (data.toString('ascii', entry, entry + 4) === 'name') {
        nameOffset = data.readUInt32BE(entry + 8);
        nameLength = data.readUInt32BE(entry + 12);
        break;
      }
    }
    if (nameOffset < 0 || nameOffset + nameLength > data.length || nameLength < 6) return '';
    const count = data.readUInt16BE(nameOffset + 2);
    const stringsBase = nameOffset + data.readUInt16BE(nameOffset + 4);
    const candidates = [];
    for (let i = 0; i < count; i++) {
      const entry = nameOffset + 6 + i * 12;
      if (entry + 12 > nameOffset + nameLength) break;
      const platform = data.readUInt16BE(entry);
      const nameId = data.readUInt16BE(entry + 6);
      const length = data.readUInt16BE(entry + 8);
      const offset = data.readUInt16BE(entry + 10);
      if (nameId !== 16 && nameId !== 1) continue;
      const start = stringsBase + offset;
      if (start + length > nameOffset + nameLength) continue;
      let value;
      if (platform === 0 || platform === 3) {
        const evenLength = length - (length % 2);
        // OpenType Unicode strings are big endian; swap bytes for Node's UTF-16LE decoder.
        const bytes = Buffer.from(data.subarray(start, start + evenLength));
        for (let j = 0; j < bytes.length; j += 2) [bytes[j], bytes[j + 1]] = [bytes[j + 1], bytes[j]];
        value = bytes.toString('utf16le').replace(/[\u0000-\u001f]+/g, '').trim();
      } else {
        value = data.toString('latin1', start, start + length).replace(/[\u0000-\u001f]+/g, '').trim();
      }
      if (value) candidates.push({ value, score: (nameId === 16 ? 4 : 0) + (platform === 3 ? 2 : platform === 0 ? 1 : 0) });
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0]?.value || '';
  } catch {
    return '';
  }
}

function sanitizeFileName(name) {
  const base = path.basename(String(name || 'video.mp4'));
  const ext = path.extname(base).toLowerCase();
  const stem = base
    .slice(0, base.length - ext.length)
    .normalize('NFKD')
    .replace(/[^\w\-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'video';
  return `${stem}${ALLOWED_EXT.has(ext) ? ext : '.mp4'}`;
}

function safeResolveIn(dir, name) {
  if (!name || typeof name !== 'string') return null;
  if (name.includes('\0') || name.includes('/') || name.includes('\\')) return null;
  const base = path.basename(name);
  if (base !== name || base === '.' || base === '..') return null;
  const dirResolved = path.resolve(dir);
  const full = path.resolve(dirResolved, base);
  if (path.dirname(full) !== dirResolved) return null;
  return full;
}

function getMetaPath(outName) {
  const safeBase = path.basename(String(outName || ''));
  if (!safeBase) return null;
  return path.join(META_DIR, `${safeBase}.json`);
}

function sanitizeAiMeta(raw) {
  if (!raw || typeof raw !== 'object' || !raw.fromAi) return null;
  const hashtags = Array.isArray(raw.hashtags)
    ? raw.hashtags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 20)
    : [];
  return {
    fromAi: true,
    title: String(raw.title || '').trim().slice(0, 100),
    caption: String(raw.caption || '').trim().slice(0, 1500),
    reason: String(raw.reason || '').trim().slice(0, 260),
    badge: String(raw.badge || 'REKOMENDASI').trim().toUpperCase().slice(0, 20),
    isGold: Boolean(raw.isGold),
    start: String(raw.start || '').trim().slice(0, 16),
    end: String(raw.end || '').trim().slice(0, 16),
    type: String(raw.type || '').trim().slice(0, 40),
    hook: String(raw.hook || '').trim().slice(0, 260),
    qc_note: String(raw.qc_note || '').trim().slice(0, 240),
    hashtags,
    ...(typeof raw.campaign_match === 'boolean' ? { campaign_match: raw.campaign_match } : {}),
  };
}

function saveOutputMeta(outName, meta) {
  const clean = sanitizeAiMeta(meta);
  if (!clean) return;
  const p = getMetaPath(outName);
  if (!p) return;
  try {
    fs.writeFileSync(p, JSON.stringify(clean, null, 2), 'utf8');
  } catch {}
}

function readOutputMeta(outName) {
  const p = getMetaPath(outName);
  if (!p || !fs.existsSync(p)) return null;
  try {
    return sanitizeAiMeta(JSON.parse(fs.readFileSync(p, 'utf8')));
  } catch {
    return null;
  }
}

function deleteOutputMeta(outName) {
  const p = getMetaPath(outName);
  if (!p) return;
  try {
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch {}
}

function listVideoFiles(dir, includeUrls) {
  try {
    return fs.readdirSync(dir)
      .filter((f) => ALLOWED_EXT.has(path.extname(f).toLowerCase()))
      .map((name) => {
        const st = fs.statSync(path.join(dir, name));
        const item = {
          name,
          size: st.size,
          mtime: st.mtimeMs,
        };
        if (includeUrls) {
          const enc = encodeURIComponent(name);
          item.url = `/output/${enc}`;
          item.downloadUrl = `/api/download/${enc}`;
          item.meta = readOutputMeta(name);
        }
        return item;
      })
      .sort((a, b) => b.mtime - a.mtime);
  } catch {
    return [];
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('Ukuran data terlalu besar (maks 5 MB).'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Body JSON tidak valid.'));
      }
    });
    req.on('error', reject);
  });
}

function pipeFileStream(res, filePath, opts) {
  const stream = opts ? fs.createReadStream(filePath, opts) : fs.createReadStream(filePath);
  res.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.on('error', () => {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
}

function serveMediaWithRange(req, res, filePath, asAttachment = false) {
  fs.stat(filePath, (err, stat) => {
    if (err || !stat.isFile()) {
      sendJson(res, 404, { ok: false, error: 'File tidak ditemukan.' });
      return;
    }
    const isHead = req.method === 'HEAD';
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap = {
      '.mp4': 'video/mp4',
      '.m4v': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.mkv': 'video/x-matroska',
      '.avi': 'video/x-msvideo',
      '.ts': 'video/mp2t',
    };
    const contentType = mimeMap[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
    };
    if (asAttachment) {
      headers['Content-Disposition'] = `attachment; filename="${path.basename(filePath).replace(/"/g, '')}"`;
      headers['Content-Length'] = stat.size;
      res.writeHead(200, headers);
      if (isHead) return res.end();
      return pipeFileStream(res, filePath);
    }

    const range = req.headers.range;
    if (!range) {
      headers['Content-Length'] = stat.size;
      res.writeHead(200, headers);
      if (isHead) return res.end();
      return pipeFileStream(res, filePath);
    }

    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m || (m[1] === '' && m[2] === '')) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    let start;
    let end;
    if (m[1] === '') {
      const suffix = parseInt(m[2], 10);
      if (Number.isNaN(suffix) || suffix <= 0) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        res.end();
        return;
      }
      start = Math.max(0, stat.size - suffix);
      end = stat.size - 1;
    } else {
      start = parseInt(m[1], 10);
      end = m[2] === '' ? stat.size - 1 : parseInt(m[2], 10);
    }
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    end = Math.min(end, stat.size - 1);
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
    headers['Content-Length'] = end - start + 1;
    res.writeHead(206, headers);
    if (isHead) return res.end();
    pipeFileStream(res, filePath, { start, end });
  });
}

function parseTimeToSeconds(val) {
  const s = String(val || '').trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const parts = s.split(':').map((p) => p.trim());
  if (parts.length < 2 || parts.length > 3) return null;
  if (parts.some((p) => !/^\d+(\.\d+)?$/.test(p))) return null;
  const nums = parts.map(Number);
  if (nums.length === 2) return nums[0] * 60 + nums[1];
  return nums[0] * 3600 + nums[1] * 60 + nums[2];
}

function formatHMS(sec) {
  const total = Math.max(0, Math.floor(sec));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  const frac = sec - Math.floor(sec);
  return frac > 0.01
    ? `${pad(h)}:${pad(m)}:${pad(s)}.${String(Math.round(frac * 100)).padStart(2, '0')}`
    : `${pad(h)}:${pad(m)}:${pad(s)}`;
}

function resolvePreset(ratio, quality) {
  const tajam = quality === 'tajam';
  const table = {
    '9:16': tajam ? { W: 1080, H: 1920, maxH: 1080 } : { W: 720, H: 1280, maxH: 720 },
    '1:1':  tajam ? { W: 1080, H: 1080, maxH: 1080 } : { W: 720, H: 720, maxH: 720 },
    '4:5':  tajam ? { W: 1080, H: 1350, maxH: 1080 } : { W: 720, H: 900, maxH: 720 },
    '4:3':  tajam ? { W: 1440, H: 1080, maxH: 1080 } : { W: 960, H: 720, maxH: 720 },
    '16:9': tajam ? { W: 1920, H: 1080, maxH: 1080 } : { W: 1280, H: 720, maxH: 720 },
  };
  return table[ratio] || table['9:16'];
}

function toEven(n, min = 2, max = 99999) {
  const clamped = Math.max(min, Math.min(max, Math.round(n)));
  return clamped % 2 === 0 ? clamped : Math.max(min, clamped - 1);
}

function parseFfmpegTimeSec(line) {
  const m = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(line);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

const jobs = new Map();
const aiJobs = new Map();
const transcriptCache = new Map();

function saveTranscriptCache(key, value) {
  transcriptCache.set(key, value);
  if (transcriptCache.size > 20) {
    const oldest = transcriptCache.keys().next().value;
    transcriptCache.delete(oldest);
  }
}

function pushLog(job, line) {
  const clean = String(line || '').trim();
  if (!clean) return;
  job.logs.push(clean.slice(0, 260));
  if (job.logs.length > 80) job.logs.shift();
}

function killProcTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  try {
    if (process.platform === 'win32' && proc.pid) {
      spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      proc.kill('SIGTERM');
    }
  } catch {
    try { proc.kill(); } catch {}
  }
}

function runSpawn(job, cmd, args, { cwd = ROOT_DIR, env = process.env, onLine, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    if (job.cancelled) return reject(new Error('Dibatalkan pengguna.'));
    const proc = spawn(cmd, args, { cwd, env, shell: false, windowsHide: true });
    job.proc = proc;

    let stdout = '';
    let stderr = '';
    let outBuf = '';
    let errBuf = '';
    let timedOut = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        killProcTree(proc);
      }, timeoutMs)
      : null;

    proc.stdout.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stdout += text;
      outBuf += text;
      const lines = outBuf.split(/\r?\n|\r/);
      outBuf = lines.pop() || '';
      for (const l of lines) {
        if (onLine) onLine(l, 'stdout');
      }
    });

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderr += text;
      errBuf += text;
      const lines = errBuf.split(/\r?\n|\r/);
      errBuf = lines.pop() || '';
      for (const l of lines) {
        if (onLine) onLine(l, 'stderr');
      }
    });

    proc.on('error', (err) => {
      if (timer) clearTimeout(timer);
      job.proc = null;
      reject(new Error(`Gagal menjalankan ${cmd}: ${err.message}`));
    });

    proc.on('close', (code) => {
      if (timer) clearTimeout(timer);
      job.proc = null;
      if (outBuf && onLine) onLine(outBuf, 'stdout');
      if (errBuf && onLine) onLine(errBuf, 'stderr');
      if (job.cancelled) return reject(new Error('Dibatalkan pengguna.'));
      if (timedOut) return reject(new Error(`Proses ${cmd} melewati batas waktu ${Math.round(timeoutMs / 1000)} detik.`));
      resolve({ code, stdout, stderr });
    });
  });
}

async function probeVideo(job, filePath) {
  if (!TOOLS.ffprobeOk) {
    return { width: 1280, height: 720, duration: 0, hasAudio: true };
  }
  const r = await runSpawn(job, 'ffprobe', [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);
  if (r.code !== 0) {
    return { width: 1280, height: 720, duration: 0, hasAudio: true };
  }
  try {
    const data = JSON.parse(r.stdout);
    const streams = data.streams || [];
    const vs = streams.find((s) => s.codec_type === 'video') || {};
    const hasAudio = streams.some((s) => s.codec_type === 'audio');
    let width = Number(vs.width) || 1280;
    let height = Number(vs.height) || 720;
    const rotTag = vs.tags && vs.tags.rotate ? Number(vs.tags.rotate) : 0;
    const sdRot = (vs.side_data_list || []).find((d) => typeof d.rotation === 'number');
    const rot = Math.abs(rotTag || (sdRot ? sdRot.rotation : 0));
    if (rot === 90 || rot === 270) {
      const tmp = width; width = height; height = tmp;
    }
    const duration = Number((data.format && data.format.duration) || vs.duration || 0) || 0;
    return { width, height, duration, hasAudio };
  } catch {
    return { width: 1280, height: 720, duration: 0, hasAudio: true };
  }
}

function parseLastJson(text) {
  const lines = String(text || '').trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (l.startsWith('{') && l.endsWith('}')) {
      try { return JSON.parse(l); } catch {}
    }
  }
  return null;
}

function findRawDownloaded(jobId) {
  const prefix = `${jobId}-raw.`;
  const files = fs.readdirSync(TEMP_DIR).filter((f) => {
    if (!f.startsWith(prefix)) return false;
    if (f.endsWith('.part') || f.endsWith('.ytdl') || f.endsWith('.temp')) return false;
    return true;
  });
  if (!files.length) return null;
  files.sort((a, b) => fs.statSync(path.join(TEMP_DIR, b)).size - fs.statSync(path.join(TEMP_DIR, a)).size);
  return path.join(TEMP_DIR, files[0]);
}

function cleanupTempPrefix(prefix) {
  try {
    const files = fs.readdirSync(TEMP_DIR)
      .filter((name) => name.startsWith(prefix))
      .map((name) => path.join(TEMP_DIR, name));
    cleanupTempFiles(files);
  } catch {}
}

function cleanupTempFiles(files) {
  for (const f of files) {
    if (!f) continue;
    try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch {}
  }
}

async function processAiJob(job, cfg) {
  const mode = ['manual', 'local'].includes(cfg.mode) ? cfg.mode : 'api';
  const sourceType = cfg.sourceType === 'upload' ? 'upload' : 'youtube';
  const maxClips = mode === 'local'
    ? (sourceType === 'youtube'
      ? Math.floor(Math.max(1, Math.min(30, Number(cfg.maxClips) || 1)))
      : 1)
    : Math.floor(Math.max(1, Math.min(15, Number(cfg.maxClips) || 1)));
  const minDur = Math.max(5, Number(cfg.minDur) || 20);
  const maxDur = Math.max(minDur + 5, Number(cfg.maxDur) || 75);
  const maxScanSeconds = aiFinder.getMaxScanSeconds(ROOT_DIR, cfg.maxScanSeconds || MAX_SCAN_SECONDS);
  const campaignBrief = String(cfg.campaignBrief || '').trim();
  const focusHint = String(cfg.focusHint || '').trim();
  const userApiKey = String(cfg.apiKey || cfg.userApiKey || '').trim();
  const userModel = String(cfg.model || '').trim();
  const whisperModel = cfg.whisperModel === 'tiny' ? 'tiny' : 'base';
  const language = cfg.language || 'id';
  pushLog(job, `Memulai analisis ${sourceType === 'youtube' ? 'link YouTube' : 'video lokal'} dalam mode ${mode}.`);

  if (mode === 'api') {
    const aiCfg = aiFinder.getAiConfig(ROOT_DIR, userApiKey, userModel);
    if (!aiCfg.hasApiKey) {
      throw new Error('Isi Gemini API Key dulu di kotak API Key untuk memakai fitur AI otomatis.');
    }
  }
  let localModel = null;
  if (mode === 'local' && sourceType === 'upload') {
    pushLog(job, 'Jalur: llama-cli lokal untuk video upload.');
    localModel = aiFinder.getLocalModelConfig(ROOT_DIR);
    if (!localModel.modelFound) {
      throw new Error(`Model AI lokal belum ditemukan: ${localModel.modelPath}`);
    }
    if (!localModel.runnerFound) {
      throw new Error('Runtime llama.cpp belum ditemukan. Letakkan llama-cli.exe di folder models atau tools, atau atur LLAMA_CLI_PATH. Mode lokal tidak memakai API key.');
    }
  }

  let tr = null;
  let sourceUrl = '';
  const tempToClean = [];

  try {
    if (sourceType === 'upload') {
      const upPath = safeResolveIn(UPLOADS_DIR, cfg.uploadFile);
      if (!upPath || !fs.existsSync(upPath)) {
        throw new Error('Pilih atau upload video lokal dari galeri terlebih dahulu.');
      }
      const st = fs.statSync(upPath);
      const cacheKey = `up:${cfg.uploadFile}:${st.size}:${Math.round(st.mtimeMs)}:${whisperModel}:${language}:${maxScanSeconds}`;

      if (transcriptCache.has(cacheKey)) {
        tr = transcriptCache.get(cacheKey);
        job.percent = 55;
        job.message = 'Memakai cache transkrip video lokal...';
      } else {
        if (!TOOLS.ffmpegOk) throw new Error('FFmpeg tidak terdeteksi di sistem.');
        if (!TOOLS.pythonCmd || !fs.existsSync(ENGINE_PATH)) {
          throw new Error('engine.py atau Python venv belum ditemukan di folder lingkaclips.ai.');
        }
        job.percent = 12;
        job.message = 'Mengecek informasi video lokal...';
        const meta = await probeVideo(job, upPath);
        if (!meta.hasAudio) {
          throw new Error('Video lokal ini tidak punya audio/suara untuk dicari momennya.');
        }

        const wavPath = path.join(TEMP_DIR, `ai-${job.id}.wav`);
        const jsonPath = path.join(TEMP_DIR, `ai-${job.id}.json`);
        tempToClean.push(wavPath, jsonPath);

        const capped = meta.duration > maxScanSeconds;
        const capLabel = geminiHelper
          ? geminiHelper.formatSeconds(maxScanSeconds)
          : `${Math.round(maxScanSeconds / 60)} menit`;
        job.percent = 20;
        job.message = capped
          ? `Mengekstrak audio video lokal (batas ${capLabel})...`
          : 'Mengekstrak audio video lokal...';

        const extractArgs = ['-y', '-nostats', '-i', upPath];
        if (capped) extractArgs.push('-t', String(maxScanSeconds));
        extractArgs.push('-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath);

        const ra = await runSpawn(job, 'ffmpeg', extractArgs);
        if (ra.code !== 0 || !fs.existsSync(wavPath)) {
          throw new Error('Gagal mengekstrak audio dari video lokal.');
        }

        job.percent = 36;
        job.message = `Mentranskrip audio lokal (Whisper ${whisperModel})...`;
        const rw = await runSpawn(job, TOOLS.pythonCmd, [
          ENGINE_PATH, 'transcribe-text',
          '--audio', wavPath,
          '--out-json', jsonPath,
          '--model', whisperModel,
          '--language', language,
        ], {
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
          onLine: (l, src) => {
            if (src === 'stderr' && l.includes('Mentranskrip')) job.percent = 50;
          },
        });
        const wres = parseLastJson(rw.stdout);
        if (rw.code !== 0 || !wres || !wres.ok || !fs.existsSync(jsonPath)) {
          throw new Error(`Transkrip video lokal gagal: ${(wres && wres.error) || rw.stderr.slice(-200)}`);
        }

        const segs = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        const parsed = aiFinder.segmentsToTranscript(segs, meta.duration);
        if (!parsed.transcript) {
          throw new Error('Tidak ada ucapan yang terdeteksi di video lokal ini.');
        }
        tr = { ...parsed, lang: wres.language || language };
        saveTranscriptCache(cacheKey, tr);
      }
    } else {
      const url = String(cfg.url || '').trim();
      if (!/^https?:\/\//i.test(url)) {
        throw new Error('Tempel link video yang valid (diawali http:// atau https://).');
      }
      sourceUrl = url;
      const cacheKey = `yt:${url}`;
      if (transcriptCache.has(cacheKey)) {
        tr = transcriptCache.get(cacheKey);
        job.percent = 55;
        job.message = 'Memakai cache transkrip online...';
        pushLog(job, 'Memakai cache subtitle; tidak ada video yang diunduh untuk analisis.');
      } else {
        job.percent = 25;
        job.message = 'Menarik teks subtitle dari link online...';
        pushLog(job, 'Mengambil subtitle YouTube dengan --skip-download.');
        tr = await aiFinder.fetchYoutubeTranscript(TOOLS.ytdlp, url, TEMP_DIR);
        saveTranscriptCache(cacheKey, tr);
        pushLog(job, `Subtitle siap: ${tr.lines} baris untuk dianalisis.`);
      }
    }

    let localFallbackReason = '';
    if (mode === 'local' && sourceType === 'youtube') {
      if (campaignBrief || focusHint) {
        localFallbackReason = 'vid2context tidak mendukung focusHint/campaignBrief.';
        pushLog(job, 'Jalur: llama-cli lokal; vid2context dilewati karena focusHint/campaignBrief belum didukung.');
      } else {
        pushLog(job, `Jalur: mencoba vid2context untuk ${maxClips} momen tanpa mengirim API key.`);
        const cancelController = new AbortController();
        const cancelPoll = setInterval(() => {
          if (job.cancelled) cancelController.abort();
        }, 100);

        try {
          const vid2contextClient = require('./vid2context-client');
          const response = await vid2contextClient.fetchKeyMoments(sourceUrl, maxClips, {
            signal: cancelController.signal,
            timeoutMs: 600000,
          });
          if (job.cancelled) throw new Error('Dibatalkan pengguna.');

          const transcriptLines = tr.transcript.split(/\r?\n/).flatMap((line) => {
            const match = /^\s*\[?\s*(\d{1,2}:\d{2}(?::\d{2})?)\s*\]?\s*(.*)$/.exec(line);
            if (!match) return [];
            const sec = geminiHelper.parseTimeToSeconds(match[1]);
            const text = match[2].trim();
            return sec === null || !text ? [] : [{ sec, text }];
          });
          const videoEndSec = tr.durationSec > 0
            ? Math.min(Math.floor(tr.durationSec), maxScanSeconds)
            : maxScanSeconds;
          const uniqueStarts = [...new Map(response.moments.slice(0, maxClips)
            .map((moment) => ({
              startSec: Math.floor(Number(moment && moment.startSec)),
              title: String(moment && moment.title || '').trim().slice(0, 75),
              reason: String(moment && moment.why || '').trim().slice(0, 260),
            }))
            .filter((moment) => Number.isFinite(moment.startSec)
              && moment.startSec >= 0
              && moment.startSec < videoEndSec
              && moment.title)
            .sort((a, b) => a.startSec - b.startSec)
            .map((moment) => [moment.startSec, moment])).values()];
          const momentCandidates = [];
          let occupiedUntil = -1;

          for (let i = 0; i < uniqueStarts.length; i++) {
            const moment = uniqueStarts[i];
            if (moment.startSec < occupiedUntil) continue;

            const minEndSec = moment.startSec + minDur;
            const maxEndSec = Math.min(moment.startSec + maxDur, videoEndSec);
            if (minEndSec > maxEndSec) continue;

            const nextStartSec = uniqueStarts.slice(i + 1)
              .find((next) => next.startSec > moment.startSec)?.startSec ?? Infinity;
            const boundaries = [];
            for (let lineIndex = 0; lineIndex < transcriptLines.length; lineIndex++) {
              const line = transcriptLines[lineIndex];
              if (line.sec < minEndSec || line.sec > maxEndSec) continue;
              const previousText = transcriptLines[lineIndex - 1]?.text || '';
              boundaries.push({
                sec: line.sec,
                sentenceEnd: /[.!?…]["'”’)\]]*$/.test(previousText),
              });
            }

            const beforeNextStart = boundaries.filter((boundary) => boundary.sec <= nextStartSec);
            const eligible = beforeNextStart.length ? beforeNextStart : boundaries;
            if (!eligible.length) continue;
            const sentenceEnds = eligible.filter((boundary) => boundary.sentenceEnd);
            const endSec = (sentenceEnds.length ? sentenceEnds : eligible).at(-1).sec;
            if (endSec < minEndSec || endSec > maxEndSec) continue;

            momentCandidates.push({
              id: momentCandidates.length + 1,
              startSec: moment.startSec,
              endSec,
              duration: endSec - moment.startSec,
              title: moment.title || 'Gold Moment',
              reason: moment.reason,
            });
            occupiedUntil = endSec;
          }

          if (!momentCandidates.length) {
            throw new Error('vid2context tidak mengembalikan momen dengan batas durasi valid pada transkrip.');
          }

          const clips = momentCandidates.map((candidate, index) => ({
            ...geminiHelper.parseLocalMomentChoice(JSON.stringify({
              candidate_id: candidate.id,
              title: candidate.title,
              reason: candidate.reason,
            }), [candidate]),
            index: index + 1,
            isGold: index === 0,
            badge: index === 0 ? 'GOLD' : 'REKOMENDASI',
          }));
          if (job.cancelled) throw new Error('Dibatalkan pengguna.');

          for (const clip of clips) {
            pushLog(job, `Momen vid2context: ${clip.start}–${clip.end} (${clip.duration} detik).`);
          }
          job.status = 'done';
          job.percent = 100;
          job.message = clips.length < maxClips
            ? `Diminta ${maxClips}, ditemukan ${clips.length} momen lokal dari vid2context.`
            : `${clips.length} momen lokal dari vid2context siap.`;
          job.result = {
            mode: 'local',
            sourceType,
            lang: tr.lang,
            durationSec: tr.durationSec,
            maxScanSeconds,
            briefApplied: false,
            model: 'vid2context',
            requestedCount: maxClips,
            moments: clips,
            backupMoments: [],
            clips,
            prompt: '',
          };
          return;
        } catch (err) {
          if (job.cancelled) throw new Error('Dibatalkan pengguna.');
          localFallbackReason = String(err.message || err).trim().slice(0, 240);
          pushLog(job, `vid2context gagal/tidak memberi hasil valid (${err.message}); beralih ke llama-cli lokal.`);
        } finally {
          clearInterval(cancelPoll);
        }
      }
    }

    if (mode === 'local' && !localModel) {
      localModel = aiFinder.getLocalModelConfig(ROOT_DIR);
      if (!localModel.modelFound) {
        throw new Error(`Model AI lokal belum ditemukan: ${localModel.modelPath}`);
      }
      if (!localModel.runnerFound) {
        throw new Error('Runtime llama.cpp belum ditemukan. Letakkan llama-cli.exe di folder models atau tools, atau atur LLAMA_CLI_PATH. Mode lokal tidak memakai API key.');
      }
    }

    const prompt = mode === 'local' ? '' : aiFinder.buildHighlightPrompt(
      tr.transcript,
      maxClips,
      focusHint,
      tr.durationSec,
      campaignBrief,
      { rootDir: ROOT_DIR, maxScanSeconds, minDur, maxDur, sourceUrl }
    );
    const localCandidates = mode === 'local'
      ? geminiHelper.buildLocalMomentCandidates(tr.transcript, {
        durationSec: tr.durationSec,
        maxScanSeconds,
        minDur,
        maxDur,
      })
      : [];
    const localPrompt = mode === 'local'
      ? geminiHelper.buildLocalMomentPrompt(localCandidates, { focusHint, campaignBrief })
      : '';
    if (mode === 'local') {
      pushLog(job, `${localCandidates.length} kandidat segmen berdurasi valid disiapkan.`);
    }

    if (mode === 'manual') {
      job.status = 'done';
      job.percent = 100;
      job.message = `Transkrip siap (${tr.lines} baris).`;
      job.result = {
        mode: 'manual',
        sourceType,
        lang: tr.lang,
        lines: tr.lines,
        durationSec: tr.durationSec,
        maxScanSeconds,
        briefApplied: Boolean(campaignBrief),
        transcript: tr.transcript,
        prompt,
      };
      return;
    }

    if (mode === 'local') {
      const promptPath = path.join(TEMP_DIR, `ai-${job.id}-local-prompt.txt`);
      const schemaPath = path.join(TEMP_DIR, `ai-${job.id}-local-schema.json`);
      tempToClean.push(promptPath, schemaPath);
      fs.writeFileSync(promptPath, localPrompt, 'utf8');
      fs.writeFileSync(schemaPath, JSON.stringify({
        type: 'object',
        properties: {
          candidate_id: { type: 'integer', enum: localCandidates.map((candidate) => candidate.id) },
          title: { type: 'string', maxLength: 75 },
          reason: { type: 'string', maxLength: 260 },
        },
        required: ['candidate_id', 'title', 'reason'],
        additionalProperties: false,
      }), 'utf8');

      job.percent = 72;
      job.message = 'Model lokal sedang memilih satu segmen dari kandidat subtitle...';
      pushLog(job, `Model ${path.basename(localModel.modelPath)} sedang memilih satu segmen.`);
      const cpuCount = (os.cpus() || []).length || 1;
      const inferenceStartedAt = Date.now();
      let lastProgressLogAt = 0;
      const progressTimer = setInterval(() => {
        const elapsedSeconds = Math.floor((Date.now() - inferenceStartedAt) / 1000);
        job.message = `Model lokal sedang memilih segmen (${elapsedSeconds} detik)...`;
        if (elapsedSeconds - lastProgressLogAt >= 15) {
          pushLog(job, job.message);
          lastProgressLogAt = elapsedSeconds;
        }
      }, 1000);
      let result;
      try {
        result = await runSpawn(job, localModel.runnerPath, [
          '-m', localModel.modelPath,
          '-f', promptPath,
          '-jf', schemaPath,
          '-n', '256',
          '-c', '16384',
          '-t', String(Math.max(1, Math.min(4, cpuCount - 1))),
          '-ngl', '0',
          '--temp', '0.2',
          '--top-p', '0.9',
          '--reasoning', 'off',
          '--no-display-prompt',
          '--single-turn',
          '--simple-io',
          '--jinja',
          '--log-disable',
        ], {
          env: aiFinder.getLocalModelEnv(),
          timeoutMs: 600000,
          onLine: (line, source) => {
            if (source === 'stderr' && /load|prompt|eval|token/i.test(line)) {
              job.message = `Model lokal sedang menganalisis transkrip: ${line.slice(0, 100)}`;
              pushLog(job, job.message);
            }
          },
        });
      } finally {
        clearInterval(progressTimer);
      }

      if (result.code !== 0) {
        throw new Error(`Analisis model lokal gagal: ${result.stderr.trim().slice(-500) || result.stdout.trim().slice(-300) || `llama-cli keluar dengan kode ${result.code}.`}`);
      }

      const clips = [
        geminiHelper.parseLocalMomentChoice(result.stdout, localCandidates, {
          hasBrief: Boolean(campaignBrief),
        }),
      ];
      pushLog(job, `Momen dipastikan: ${clips[0].start}–${clips[0].end} (${clips[0].duration} detik).`);
      job.status = 'done';
      job.percent = 100;
      const requestedCount = sourceType === 'youtube' ? maxClips : 1;
      const fallbackReason = sourceType === 'youtube' ? localFallbackReason : '';
      job.message = fallbackReason
        ? `Diminta ${requestedCount}, ditemukan 1. Fallback llama-cli: ${fallbackReason}`
        : 'Gold moment lokal siap. Tidak ada API Gemini yang digunakan.';
      job.result = {
        mode: 'local',
        sourceType,
        lang: tr.lang,
        durationSec: tr.durationSec,
        maxScanSeconds,
        briefApplied: Boolean(campaignBrief),
        model: path.basename(localModel.modelPath),
        requestedCount,
        ...(fallbackReason ? { fallbackReason } : {}),
        moments: clips,
        backupMoments: [],
        clips,
        prompt: localPrompt,
      };
      return;
    }

    job.percent = 72;
    job.message = `Gemini sedang memilih tepat ${maxClips} momen sesuai pilihan...`;

    const aiRes = await aiFinder.findHighlightsWithGemini({
      rootDir: ROOT_DIR,
      userApiKey,
      userModel,
      transcript: tr.transcript,
      maxClips,
      focusHint,
      campaignBrief,
      sourceUrl,
      durationSec: tr.durationSec,
      minDur,
      maxDur,
      maxScanSeconds,
    });

    job.status = 'done';
    job.percent = 100;
    const mainMoments = aiRes.moments.slice(0, maxClips);
    const backupMoments = [];
    job.message = `${mainMoments.length} momen siap sesuai jumlah yang diminta.`;
    job.result = {
      mode: 'api',
      sourceType,
      lang: tr.lang,
      durationSec: tr.durationSec,
      maxScanSeconds,
      briefApplied: Boolean(aiRes.briefApplied),
      model: aiRes.model,
      requestedCount: maxClips,
      moments: mainMoments,
      backupMoments,
      clips: aiRes.clips,
      prompt: aiRes.prompt,
    };
  } finally {
    cleanupTempFiles(tempToClean);
  }
}

function buildFilterGraph({ layout, W, H, srcW, srcH, face, camRatio, blurFgRatio, camPosition, camZoom, assRelPath, lookTheme }) {
  let base;
  if (layout === 'zoom') {
    base = `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1[vbase]`;
  } else if (layout === 'face') {
    const cx = face && typeof face.cx === 'number' ? face.cx : 0.5;
    const cy = face && typeof face.cy === 'number' ? face.cy : 0.42;
    const sc = Math.max(W / srcW, H / srcH);
    const sw = Math.max(W, toEven(srcW * sc, W));
    const sh = Math.max(H, toEven(srcH * sc, H));
    const x = Math.round(Math.max(0, Math.min(sw - W, cx * sw - W / 2)));
    const y = Math.round(Math.max(0, Math.min(sh - H, cy * sh - H / 2)));
    base = `[0:v]scale=${sw}:${sh}:flags=lanczos,crop=${W}:${H}:${x}:${y},setsar=1[vbase]`;
  } else if (layout === 'split_podcast') {
    const faces = Array.isArray(face && face.faces) ? face.faces.slice(0, 2).sort((a, b) => a.cx - b.cx) : [];
    if (faces.length < 2) {
      const targetAspect = 4 / 5;
      let cropW = srcW;
      let cropH = srcH;
      if (srcW / srcH > targetAspect) cropW = toEven(srcH * targetAspect, 2, srcW);
      else cropH = toEven(srcW / targetAspect, 2, srcH);
      const cropX = toEven((srcW - cropW) / 2, 0, srcW - cropW);
      const cropY = toEven((srcH - cropH) / 2, 0, srcH - cropH);
      const bw = toEven(W / 4, 64, W);
      const bh = toEven(H / 4, 64, H);
      base = `[0:v]split=2[vbg][vfg];[vbg]scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},boxblur=5:2,scale=${W}:${H}:flags=bilinear,eq=brightness=-0.05,setsar=1[bg];[vfg]crop=${cropW}:${cropH}:${cropX}:${cropY},scale=${W}:${H}:force_original_aspect_ratio=decrease,setsar=1[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[vbase]`;
    } else {
    const panelH = H / 2;
    const panelAspect = W / panelH;
    let cropW = toEven(Math.min(srcW, srcH * panelAspect, srcW * 0.50), 2, srcW);
    let cropH = toEven(cropW / panelAspect, 2, srcH);
    if (cropH > srcH) {
      cropH = toEven(srcH, 2, srcH);
      cropW = toEven(Math.min(srcW, cropH * panelAspect), 2, srcW);
    }
    const panelCrop = (item) => {
      const centerX = item.cx * srcW;
      const faceY = item.cy * srcH;
      const x = toEven(Math.max(0, Math.min(srcW - cropW, centerX - cropW / 2)), 0, srcW - cropW);
      const y = toEven(Math.max(0, Math.min(srcH - cropH, faceY - cropH * 0.40)), 0, srcH - cropH);
      return `${cropW}:${cropH}:${x}:${y}`;
    };
    const upperCrop = panelCrop(faces[0]);
    const lowerCrop = panelCrop(faces[1]);
    base = `[0:v]split=2[va][vb];[va]crop=${upperCrop},scale=${W}:${panelH}:flags=lanczos,setsar=1[upper];[vb]crop=${lowerCrop},scale=${W}:${panelH}:flags=lanczos,setsar=1[lower];[upper][lower]vstack=inputs=2,drawbox=x=0:y=${panelH - 1}:w=${W}:h=3:color=black@0.55:t=fill,setsar=1[vbase]`;
    }
  } else if (layout === 'gamer') {
    const ratio = Math.max(0.28, Math.min(0.52, Number(camRatio) || 0.38));
    const topH = toEven(H * ratio, 120, H - 120);
    const botH = H - topH;
    const panelAspect = W / topH;
    const foundFace = Boolean(face && face.found && face.w > 0 && face.h > 0);
    const validCamPositions = new Set(['auto', 'top-left', 'top-right', 'bottom-left', 'bottom-right']);
    const position = validCamPositions.has(camPosition) ? camPosition : 'auto';
    const zoomValue = Number(camZoom);
    const zoom = Number.isFinite(zoomValue) && zoomValue >= 1 && zoomValue <= 2 ? zoomValue : 1;
    const maxCropW = Math.min(srcW, srcH * panelAspect);
    let fw;
    let fh;
    let fx;
    let fy;

    if (position === 'auto' && !foundFace) {
      // Keep the old centered upper crop as the safe fallback when detection misses.
      const maxCropH = Math.min(srcH, srcW / panelAspect);
      const fallbackCropH = Math.min(maxCropH * 0.72, (srcW * 0.48) / panelAspect);
      const cropW = fallbackCropH * panelAspect;
      const cropH = fallbackCropH;
      const centerX = 0.5 * srcW;
      const centerY = 0.34 * srcH;
      fw = toEven(cropW, 64, srcW);
      fh = toEven(cropH, 64, srcH);
      fx = toEven(Math.max(0, Math.min(srcW - fw, centerX - fw / 2)), 0, srcW - fw);
      fy = toEven(Math.max(0, Math.min(srcH - fh, centerY - fh / 2)), 0, srcH - fh);
    } else {
      let cropW;
      let cropH;
      let centerX = srcW / 2;
      let centerY = srcH / 2;
      if (position === 'auto') {
        const maxCropH = Math.min(srcH, srcW / panelAspect);
        centerX = face.cx * srcW;
        centerY = face.cy * srcH - face.h * srcH * 0.18;
        const desiredCropH = Math.min(maxCropH, Math.max(face.h * srcH * 2.0, face.w * srcW * 2.8 / panelAspect) / zoom);
        const desiredCropW = desiredCropH * panelAspect;
        const centeredMaxW = Math.min(
          maxCropW,
          centerX * 2,
          (srcW - centerX) * 2,
          centerY * panelAspect * 2,
          (srcH - centerY) * panelAspect * 2,
        );
        cropW = Math.min(desiredCropW, centeredMaxW * 1.15);
        cropH = cropW / panelAspect;
      } else {
        cropW = (srcW * 0.25) / zoom;
        cropW = Math.max(64, Math.min(maxCropW, cropW));
        cropH = cropW / panelAspect;
      }
      fw = toEven(cropW, 64, Math.min(srcW, maxCropW));
      fh = toEven(cropH, 64, srcH);
      if (position !== 'auto') {
        centerX = position.endsWith('left') ? fw / 2 : srcW - fw / 2;
        centerY = position.startsWith('top') ? fh / 2 : srcH - fh / 2;
      }
      fx = toEven(Math.max(0, Math.min(srcW - fw, centerX - fw / 2)), 0, srcW - fw);
      fy = toEven(Math.max(0, Math.min(srcH - fh, centerY - fh / 2)), 0, srcH - fh);
    }

    base = `[0:v]split=2[vc][vg];[vc]crop=${fw}:${fh}:${fx}:${fy},scale=${W}:${topH}:flags=lanczos:force_original_aspect_ratio=decrease,pad=${W}:${topH}:(ow-iw)/2:(oh-ih)/2,setsar=1[cam];[vg]scale=${W}:${botH}:force_original_aspect_ratio=increase,crop=${W}:${botH},setsar=1[game];[cam][game]vstack=inputs=2,setsar=1[vbase]`;
  } else {
    const bw = toEven(W / 4, 64, W);
    const bh = toEven(H / 4, 64, H);
    const blurAspects = { '4:3': 4 / 3, '1:1': 1, '4:5': 4 / 5 };
    const targetAspect = blurAspects[blurFgRatio];
    let foreground;
    if (!targetAspect) {
      foreground = `[vfg]scale=${W}:${H}:force_original_aspect_ratio=decrease,setsar=1[fg]`;
    } else {
      let cropW = srcW;
      let cropH = srcH;
      if (srcW / srcH > targetAspect) cropW = toEven(srcH * targetAspect, 2, srcW);
      else cropH = toEven(srcW / targetAspect, 2, srcH);
      const cropX = toEven((srcW - cropW) / 2, 0, srcW - cropW);
      const cropY = toEven((srcH - cropH) / 2, 0, srcH - cropH);
      foreground = `[vfg]crop=${cropW}:${cropH}:${cropX}:${cropY},scale=${W}:${H}:force_original_aspect_ratio=decrease,setsar=1[fg]`;
    }
    base = `[0:v]split=2[vbg][vfg];[vbg]scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},boxblur=5:2,scale=${W}:${H}:flags=bilinear,eq=brightness=-0.05,setsar=1[bg];${foreground};[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[vbase]`;
  }

  const lookFilters = {
    tpl_satu_kata: 'eq=contrast=1.06:saturation=1.08',
    tpl_serif_tumpuk: 'eq=contrast=1.03:saturation=0.92',
    tpl_dua_baris: 'eq=contrast=1.02:brightness=0.01:saturation=0.90',
    tpl_grunge_besar: 'eq=contrast=1.16:saturation=0.82',
    tpl_glow_merah: 'eq=contrast=1.08:saturation=1.16',
    tpl_kuning_tumpuk: 'eq=contrast=1.08:saturation=1.06',
    tpl_karaoke_abu: 'hue=s=0,eq=contrast=1.08',
    tpl_serif_halus: 'eq=contrast=1.02:brightness=0.01:saturation=0.88',
    tpl_satu_kata_bawah: 'eq=contrast=1.07:saturation=1.08',
    tpl_baris_kiri: 'eq=contrast=1.03:saturation=0.94',
    tpl_campur_font: 'eq=contrast=1.05:saturation=1.02',
  };
  const look = lookFilters[lookTheme] ? `[vbase]${lookFilters[lookTheme]},format=yuv420p[vlook]` : '';
  const src = look ? 'vlook' : 'vbase';
  if (look) base = `${base};${look}`;
  if (assRelPath) {
    return `${base};[${src}]ass=${assRelPath}:fontsdir=fonts,format=yuv420p[vout]`;
  }
  return `${base};[${src}]format=yuv420p[vout]`;
}

async function processClipJob(job, cfg, preDownloadedPath = null) {
  const tempToClean = [];
  const jobId = job.id;
  const allowedLayouts = new Set(['blur', 'zoom', 'face', 'gamer', 'split_podcast']);
  if (!allowedLayouts.has(cfg.layout)) cfg.layout = 'blur';
  let { W, H, maxH } = resolvePreset(cfg.ratio, cfg.quality);
  if (cfg.layout === 'split_podcast') {
    cfg.ratio = '9:16';
    ({ W, H, maxH } = resolvePreset('9:16', cfg.quality));
  }
  const aiMeta = sanitizeAiMeta(cfg.aiMeta);

  const rawStart = String(cfg.start || '').trim();
  const rawEnd = String(cfg.end || '').trim();
  const startSec = parseTimeToSeconds(rawStart);
  const endSec = parseTimeToSeconds(rawEnd);
  if (rawStart && startSec === null) {
    throw new Error('Format waktu mulai tidak valid. Gunakan detik, MM:SS, atau HH:MM:SS.');
  }
  if (rawEnd && endSec === null) {
    throw new Error('Format waktu selesai tidak valid. Gunakan detik, MM:SS, atau HH:MM:SS.');
  }
  if (startSec !== null && endSec !== null && endSec <= startSec) {
    throw new Error('Waktu selesai harus lebih besar dari waktu mulai.');
  }

  let workingVideo = null;

  try {
    if (preDownloadedPath) {
      workingVideo = preDownloadedPath;
    } else if (cfg.sourceType === 'upload') {
      const upPath = safeResolveIn(UPLOADS_DIR, cfg.uploadFile);
      if (!upPath || !fs.existsSync(upPath)) {
        throw new Error('File upload lokal tidak ditemukan. Upload ulang videonya dulu.');
      }
      if (startSec !== null || endSec !== null) {
        job.stage = 'trim';
        job.percent = 12;
        job.message = 'Memotong bagian video lokal...';
        pushLog(job, `Memotong video lokal (${formatHMS(startSec || 0)} - ${endSec !== null ? formatHMS(endSec) : 'akhir'})`);
        const trimmed = path.join(TEMP_DIR, `${jobId}-trimmed.mp4`);
        tempToClean.push(trimmed);
        const trimArgs = ['-y', '-nostats'];
        if (startSec !== null) trimArgs.push('-ss', String(startSec));
        if (endSec !== null) trimArgs.push('-to', String(endSec));
        trimArgs.push(
          '-i', upPath,
          '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20',
          '-c:a', 'aac', '-b:a', '160k',
          trimmed
        );
        const tr = await runSpawn(job, 'ffmpeg', trimArgs, {
          onLine: (l) => {
            if (l.includes('time=')) {
              const t = parseFfmpegTimeSec(l);
              if (t !== null && endSec !== null && startSec !== null) {
                const dur = Math.max(1, endSec - startSec);
                job.percent = Math.min(28, 12 + Math.round((t / dur) * 16));
              }
            }
          },
        });
        if (tr.code !== 0) {
          throw new Error('Gagal memotong video lokal.');
        }
        workingVideo = trimmed;
      } else {
        workingVideo = upPath;
        job.percent = 25;
      }
    } else {
      const url = String(cfg.url || '').trim();
      if (!/^https?:\/\//i.test(url)) {
        throw new Error('Masukkan link video yang valid (diawali http:// atau https://).');
      }
      if (!TOOLS.ytdlp) {
        throw new Error('yt-dlp tidak terdeteksi di server. Pastikan yt-dlp sudah terpasang.');
      }

      job.stage = 'download';
      job.percent = 5;
      job.message = startSec !== null || endSec !== null
        ? 'Mengunduh segmen klip dari YouTube...'
        : 'Mengunduh video dari link...';
      pushLog(job, `Pakai ${TOOLS.ytdlp.label} (${TOOLS.ytdlp.version})`);

      const outTpl = path.join(TEMP_DIR, `${jobId}-raw.%(ext)s`);
      const fmt = `bv*[height<=${maxH}][ext=mp4]+ba[ext=m4a]/bv*[height<=${maxH}]+ba/b[height<=${maxH}]/b`;
      const baseArgs = [
        ...TOOLS.ytdlp.prefix,
        '--no-playlist',
        '--newline',
        '--merge-output-format', 'mp4',
        '-f', fmt,
        '-o', outTpl,
      ];

      const wantSection = startSec !== null || endSec !== null;
      const onDlLine = (line) => {
        const m = /\[download\]\s+(\d+(?:\.\d+)?)%/.exec(line);
        if (m) {
          const p = parseFloat(m[1]);
          job.percent = Math.min(32, 5 + Math.round(p * 0.27));
          job.message = `${wantSection ? 'Mengunduh segmen klip' : 'Mengunduh video'}... ${Math.round(p)}%`;
        } else if (line.includes('Merging formats') || line.includes('Destination:')) {
          pushLog(job, line);
        }
      };

      if (wantSection) {
        const secStr = `*${formatHMS(startSec || 0)}-${endSec !== null ? formatHMS(endSec) : 'inf'}`;
        pushLog(job, `Unduh segmen langsung: ${secStr}`);
        job.message = 'Mengunduh segmen klip dari YouTube...';
        const r = await runSpawn(job, TOOLS.ytdlp.cmd, [
          ...baseArgs,
          '--download-sections', secStr,
          '--force-keyframes-at-cuts',
          url,
        ], { onLine: onDlLine });
        const found = findRawDownloaded(jobId);
        if (r.code === 0 && found) {
          workingVideo = found;
          tempToClean.push(found);
        } else {
          const partial = found;
          if (partial) cleanupTempFiles([partial]);
          const tailErr = r.stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
          const details = tailErr ? ` ${tailErr}` : '';
          throw new Error(`Gagal mengunduh segmen klip. Video penuh tidak diunduh.${details}`);
        }
      } else {
        const r2 = await runSpawn(job, TOOLS.ytdlp.cmd, [...baseArgs, url], { onLine: onDlLine });
        const found2 = findRawDownloaded(jobId);
        if (r2.code !== 0 || !found2) {
          const tailErr = r2.stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
          throw new Error(`Gagal mengunduh video. ${tailErr}`);
        }
        tempToClean.push(found2);
        workingVideo = found2;
      }
    }

    const meta = await probeVideo(job, workingVideo);
    pushLog(job, `Sumber: ${meta.width}x${meta.height}, ${meta.duration.toFixed(1)}s, audio=${meta.hasAudio ? 'ya' : 'tidak'}`);

    let faceInfo = { found: false, cx: 0.5, cy: 0.34 };
    const camPosition = ['auto', 'top-left', 'top-right', 'bottom-left', 'bottom-right'].includes(cfg.camPosition)
      ? cfg.camPosition : 'auto';
    const needFace = cfg.layout === 'face' || (cfg.layout === 'gamer' && camPosition === 'auto') || cfg.layout === 'split_podcast';
    if (needFace && TOOLS.pythonCmd && fs.existsSync(ENGINE_PATH)) {
      job.stage = 'face';
      job.percent = 38;
      job.message = 'Mendeteksi posisi wajah...';
      const faceArgs = [
        ENGINE_PATH, 'detect-face',
        '--video', workingVideo,
        '--samples', '24',
      ];
      if (cfg.layout === 'gamer' && camPosition === 'auto') faceArgs.push('--prefer-edges');
      if (cfg.layout === 'split_podcast') faceArgs.push('--multi');
      const rf = await runSpawn(job, TOOLS.pythonCmd, faceArgs, {
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        onLine: (l, src) => { if (src === 'stderr') pushLog(job, l); },
      });
      const parsed = parseLastJson(rf.stdout);
      if (parsed && parsed.ok) {
        faceInfo = parsed;
        pushLog(job, parsed.found
          ? (cfg.layout === 'split_podcast'
            ? `${(parsed.faces || []).length} wajah podcast terdeteksi dari ${parsed.samples} sampel stabil.`
            : `Facecam dikunci di (${parsed.cx}, ${parsed.cy}) dari ${parsed.samples} sampel konsisten.`)
          : (cfg.layout === 'gamer'
            ? 'PERINGATAN: wajah tidak ditemukan sepanjang sampel; memakai crop lama tengah-atas. Pilih posisi facecam manual bila facecam berada di pojok.'
            : (cfg.layout === 'split_podcast'
              ? 'Kurang dari 2 wajah terdeteksi; memakai Blur Fill 4:5 dan subtitle bawah.'
            : 'Wajah tidak ditemukan sepanjang sampel; memakai posisi crop default.')
          )
        );
      } else if (cfg.layout === 'gamer' || cfg.layout === 'split_podcast') {
        pushLog(job, `PERINGATAN: deteksi facecam gagal${rf.stderr ? `: ${rf.stderr.slice(-220)}` : ''}; memakai crop lama tengah-atas. Pilih posisi facecam manual bila perlu.`);
      }
    } else if ((cfg.layout === 'gamer' && camPosition === 'auto') || cfg.layout === 'split_podcast') {
      pushLog(job, cfg.layout === 'split_podcast'
        ? 'Deteksi dua wajah tidak tersedia; memakai Blur Fill 4:5 dan subtitle bawah.'
        : 'PERINGATAN: Python/OpenCV tidak tersedia; memakai crop lama tengah-atas. Pilih posisi facecam manual bila facecam berada di pojok.');
    }
    if (cfg.layout === 'gamer' && camPosition !== 'auto') {
      pushLog(job, `Facecam memakai posisi manual ${camPosition}, zoom ${Number(cfg.camZoom) || 1}x.`);
    }

    let assRelPath = null;
    let transcriptPreview = '';
    let wordCount = 0;

    if (cfg.subtitleEnabled) {
      if (!meta.hasAudio) {
        pushLog(job, 'Video tidak punya audio, subtitle dilewati.');
      } else if (!TOOLS.libassOk) {
        pushLog(job, 'FFmpeg belum mendukung libass, subtitle dilewati.');
      } else if (!TOOLS.pythonCmd || !fs.existsSync(ENGINE_PATH)) {
        throw new Error('engine.py atau Python venv belum ditemukan di folder lingkaclips.ai.');
      } else {
        job.stage = 'audio';
        job.percent = 44;
        job.message = 'Menyiapkan audio untuk Whisper...';
        const wavPath = path.join(TEMP_DIR, `${jobId}.wav`);
        tempToClean.push(wavPath);
        const ra = await runSpawn(job, 'ffmpeg', [
          '-y', '-nostats', '-i', workingVideo,
          '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
          wavPath,
        ]);
        if (ra.code !== 0 || !fs.existsSync(wavPath)) {
          throw new Error('Gagal mengekstrak audio dari klip.');
        }

        job.stage = 'whisper';
        job.percent = 50;
        job.message = `Membuat subtitle kata demi kata (Whisper ${cfg.whisperModel || 'base'})...`;
        const assPath = path.join(TEMP_DIR, `${jobId}.ass`);
        tempToClean.push(assPath);

        const pyArgs = [
          ENGINE_PATH, 'transcribe',
          '--audio', wavPath,
          '--out-ass', assPath,
          '--model', cfg.whisperModel === 'tiny' ? 'tiny' : 'base',
          '--language', cfg.language || 'id',
          '--theme', cfg.subTheme || 'hormozi',
          '--color', cfg.subColor || '#FFE14D',
          '--width', String(W),
          '--height', String(H),
          '--position', cfg.layout === 'split_podcast'
            ? ((faceInfo.faces || []).length >= 2 ? 'center' : 'bottom')
            : (cfg.subPosition || 'bottom'),
          '--font', cfg.subFont || 'Arial Black',
          '--font-scale', String(Math.max(0.6, Math.min(1.5, Number(cfg.subScale) || 1.0))),
          '--max-words', String(Math.max(0, Math.min(6, Number(cfg.subMaxWords) || 0))),
        ];
        if (cfg.subUppercase === '1' || cfg.subUppercase === '0') {
          pyArgs.push('--uppercase', cfg.subUppercase);
        }

        const rw = await runSpawn(job, TOOLS.pythonCmd, pyArgs, {
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
          onLine: (l, src) => {
            if (src === 'stderr') {
              pushLog(job, l);
              if (l.includes('Mentranskrip')) job.percent = 58;
            }
          },
        });
        const wres = parseLastJson(rw.stdout);
        if (rw.code !== 0 || !wres || !wres.ok) {
          throw new Error(`Transkrip Whisper gagal: ${(wres && wres.error) || rw.stderr.slice(-200)}`);
        }
        wordCount = Number(wres.words) || 0;
        transcriptPreview = wres.preview || '';
        if (wordCount > 0 && fs.existsSync(assPath)) {
          assRelPath = `temp/${jobId}.ass`;
          pushLog(job, `Subtitle siap: ${wordCount} kata (bahasa: ${wres.language}).`);
        } else {
          pushLog(job, 'Tidak ada ucapan terdeteksi; render lanjut tanpa subtitle.');
        }
      }
    }

    job.stage = 'render';
    job.percent = 68;
    job.message = 'Merender layout & membakar subtitle...';

    const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
    const safeTitle = String(cfg.title || (aiMeta && aiMeta.title) || '')
      .normalize('NFKD')
      .replace(/[^\w\-]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 32);
    const ratioTag = String(cfg.ratio || '9:16').replace(':', 'x');
    const outName = safeTitle
      ? `${safeTitle}-${ratioTag}-${stamp}.mp4`
      : `lingkaclips-${ratioTag}-${cfg.layout || 'blur'}-${stamp}.mp4`;
    const outPath = path.join(OUTPUT_DIR, outName);

    const filterComplex = buildFilterGraph({
      layout: cfg.layout || 'blur',
      W, H,
      srcW: meta.width,
      srcH: meta.height,
      face: faceInfo,
      camRatio: cfg.camRatio || 0.38,
      blurFgRatio: cfg.blurFgRatio || 'asli',
      camPosition,
      camZoom: cfg.camZoom,
      assRelPath,
      lookTheme: cfg.subtitleEnabled && cfg.subLook !== '0' ? cfg.subTheme : '',
    });

    const ffArgs = [
      '-y', '-nostats',
      '-i', workingVideo,
      '-filter_complex', filterComplex,
      '-map', '[vout]',
    ];
    if (meta.hasAudio) {
      ffArgs.push('-map', '0:a:0', '-c:a', 'aac', '-b:a', '128k', '-ar', '44100');
    }
    ffArgs.push(
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-preset', cfg.quality === 'tajam' ? 'veryfast' : 'ultrafast',
      '-crf', cfg.quality === 'tajam' ? '22' : '25',
      '-movflags', '+faststart',
      outPath
    );

    pushLog(job, `Render ${W}x${H} (${cfg.layout || 'blur'})${assRelPath ? ' + subtitle ASS' : ''}`);
    const rr = await runSpawn(job, 'ffmpeg', ffArgs, {
      cwd: ROOT_DIR,
      onLine: (l) => {
        if (l.includes('time=')) {
          const t = parseFfmpegTimeSec(l);
          if (t !== null && meta.duration > 0) {
            const p = Math.min(1, t / meta.duration);
            job.percent = Math.min(99, 68 + Math.round(p * 31));
            job.message = `Merender video... ${Math.round(p * 100)}%`;
          }
        }
      },
    });

    if (rr.code !== 0 || !fs.existsSync(outPath)) {
      const errTail = rr.stderr.split(/\r?\n/).filter(Boolean).slice(-5).join(' | ');
      throw new Error(`Render FFmpeg gagal. ${errTail}`);
    }

    if (aiMeta) {
      saveOutputMeta(outName, aiMeta);
    }

    const st = fs.statSync(outPath);
    const enc = encodeURIComponent(outName);
    const isCandidateBatchRender = cfg._candidateBatchRender === true;
    job.status = isCandidateBatchRender ? 'running' : 'done';
    job.stage = isCandidateBatchRender ? 'render' : 'done';
    if (!isCandidateBatchRender) job.percent = 100;
    job.message = isCandidateBatchRender ? 'Klip selesai; melanjutkan kandidat berikutnya...' : 'Klip selesai dan siap ditonton!';
    job.result = {
      name: outName,
      size: st.size,
      url: `/output/${enc}`,
      downloadUrl: `/api/download/${enc}`,
      width: W,
      height: H,
      words: wordCount,
      preview: transcriptPreview,
      meta: aiMeta,
    };
    pushLog(job, `Selesai: ${outName} (${(st.size / 1024 / 1024).toFixed(2)} MB)`);
  } finally {
    cleanupTempFiles(tempToClean);
  }
}

async function processAiClipCandidates(job, cfg) {
  const tempToClean = [];
  const tempPrefixes = [];
  const sourceType = cfg.sourceType === 'upload' ? 'upload' : 'youtube';
  const targetCount = Math.floor(Math.max(1, Math.min(15, Number(cfg.targetCount) || 1)));
  const supplied = Array.isArray(cfg.candidateMoments) ? cfg.candidateMoments.slice(0, 15) : [];
  const candidates = [];
  const seenRanges = new Set();

  for (const raw of supplied) {
    const start = String(raw.start || '').trim();
    const end = String(raw.end || '').trim();
    const startSec = parseTimeToSeconds(start);
    const endSec = parseTimeToSeconds(end);
    if (startSec === null || endSec === null || endSec - startSec < 3) {
      throw new Error('Daftar momen AI berisi timestamp yang tidak valid.');
    }
    const rangeKey = `${startSec}:${endSec}`;
    if (seenRanges.has(rangeKey) || candidates.some((candidate) => (
      startSec < candidate.endSec && endSec > candidate.startSec
    ))) continue;
    seenRanges.add(rangeKey);
    candidates.push({
      id: `candidate-${candidates.length + 1}`,
      start,
      end,
      startSec,
      endSec,
      title: String(raw.title || `Momen ${candidates.length + 1}`).trim().slice(0, 75),
      reason: String(raw.reason || '').trim().slice(0, 260),
      hook: String(raw.hook || '').trim().slice(0, 260),
      caption: String(raw.caption || '').trim().slice(0, 1200),
      hashtags: Array.isArray(raw.hashtags) ? raw.hashtags.slice(0, 20) : [],
      badge: String(raw.badge || (candidates.length === 0 ? 'GOLD' : 'REKOMENDASI')).trim(),
      isGold: raw.isGold !== false && candidates.length === 0,
      campaign_match: typeof raw.campaign_match === 'boolean' ? raw.campaign_match : undefined,
      type: String(raw.type || '').trim().slice(0, 40),
    });
  }

  if (!candidates.length || targetCount > candidates.length) {
    throw new Error('Kandidat AI yang lolos validasi tidak cukup untuk jumlah klip yang diminta.');
  }

  const userApiKey = String(cfg.apiKey || cfg.userApiKey || '').trim();
  const userModel = String(cfg.model || '').trim();
  if (!aiFinder.getAiConfig(ROOT_DIR, userApiKey, userModel).hasApiKey) {
    throw new Error('Isi Gemini API Key untuk memeriksa kualitas klip AI.');
  }

  let url = '';
  let uploadPath = null;
  if (sourceType === 'youtube') {
    url = String(cfg.url || '').trim();
    if (!/^https?:\/\//i.test(url)) {
      throw new Error('Masukkan link video yang valid untuk memeriksa kandidat AI.');
    }
    if (!TOOLS.ytdlp) {
      throw new Error('yt-dlp tidak terdeteksi di server. Pastikan yt-dlp sudah terpasang.');
    }
  } else {
    uploadPath = safeResolveIn(UPLOADS_DIR, cfg.uploadFile);
    if (!uploadPath || !fs.existsSync(uploadPath)) {
      throw new Error('File upload lokal tidak ditemukan. Upload ulang videonya dulu.');
    }
  }

  if (!TOOLS.ffmpegOk) throw new Error('FFmpeg tidak terdeteksi di sistem.');

  const { maxH } = resolvePreset(cfg.ratio, cfg.quality);
  const fmt = `bv*[height<=${maxH}][ext=mp4]+ba[ext=m4a]/bv*[height<=${maxH}]+ba/b[height<=${maxH}]/b`;
  const downloaded = [];
  const rejected = [];

  try {
    for (let i = 0; i < candidates.length; i++) {
      if (job.cancelled) throw new Error('Dibatalkan pengguna.');
      const candidate = candidates[i];
      const candidateJobId = `${job.id}-candidate-${i + 1}`;
      tempPrefixes.push(`${candidateJobId}-raw.`);
      const outPath = path.join(TEMP_DIR, `${candidateJobId}-section.mp4`);
      job.stage = 'download';
      job.percent = 5 + Math.round((i / candidates.length) * 25);
      job.message = `Mengunduh kandidat ${i + 1}/${candidates.length} (${candidate.start}–${candidate.end})...`;

      if (sourceType === 'youtube') {
        const outTpl = path.join(TEMP_DIR, `${candidateJobId}-raw.%(ext)s`);
        const section = `*${formatHMS(candidate.startSec)}-${formatHMS(candidate.endSec)}`;
        const formats = [
          { value: fmt, label: 'format video/audio terpisah' },
          { value: `b[height<=${maxH}]/b`, label: 'format video+audio gabungan' },
        ];
        let result = null;
        let found = null;
        const onLine = (line) => {
          const progress = /\[download\]\s+(\d+(?:\.\d+)?)%/.exec(line);
          if (progress) {
            const part = Number(progress[1]) / 100;
            job.percent = Math.min(30, 5 + Math.round(((i + part) / candidates.length) * 25));
          }
          if (line.includes('Destination:') || line.includes('Merging formats')) pushLog(job, line);
        };

        for (let attempt = 0; attempt < formats.length; attempt++) {
          if (attempt > 0) {
            cleanupTempPrefix(`${candidateJobId}-raw.`);
            pushLog(job, `Mencoba ulang kandidat ${i + 1} dengan ${formats[attempt].label} setelah unduhan pertama gagal.`);
          }
          const args = [
            ...TOOLS.ytdlp.prefix,
            '--no-playlist',
            '--newline',
            '--retries', '3',
            '--fragment-retries', '5',
            '--extractor-retries', '3',
            '--merge-output-format', 'mp4',
            '-f', formats[attempt].value,
            '-o', outTpl,
            '--download-sections', section,
            '--force-keyframes-at-cuts',
            url,
          ];
          result = await runSpawn(job, TOOLS.ytdlp.cmd, args, { onLine });
          found = findRawDownloaded(candidateJobId);
          if (result.code === 0 && found) break;
        }
        if (result.code !== 0 || !found) {
          cleanupTempPrefix(`${candidateJobId}-raw.`);
          const tailErr = result.stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');
          rejected.push({ title: candidate.title, reason: `Unduhan segmen gagal${tailErr ? `: ${tailErr}` : '.'}` });
          continue;
        }
        candidate.filePath = found;
        tempToClean.push(found);
      } else {
        tempToClean.push(outPath);
        const result = await runSpawn(job, 'ffmpeg', [
          '-y', '-nostats',
          '-ss', String(candidate.startSec),
          '-i', uploadPath,
          '-t', String(candidate.endSec - candidate.startSec),
          '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20',
          '-c:a', 'aac', '-b:a', '160k',
          outPath,
        ]);
        if (result.code !== 0 || !fs.existsSync(outPath)) {
          rejected.push({ title: candidate.title, reason: 'Gagal memotong kandidat dari video lokal.' });
          continue;
        }
        candidate.filePath = outPath;
        tempToClean.push(outPath);
      }
      downloaded.push(candidate);
    }

    if (!downloaded.length) {
      throw new Error(`Tidak ada segmen kandidat yang berhasil diunduh. ${rejected.map((item) => item.reason).join(' ')}`);
    }

    const reviewCandidates = [];
    for (let i = 0; i < downloaded.length; i++) {
      if (job.cancelled) throw new Error('Dibatalkan pengguna.');
      const candidate = downloaded[i];
      job.stage = 'quality';
      job.percent = 30 + Math.round((i / downloaded.length) * 20);
      job.message = `Memeriksa file kandidat ${i + 1}/${downloaded.length}...`;

      const stat = fs.statSync(candidate.filePath);
      const meta = await probeVideo(job, candidate.filePath);
      const expectedDuration = candidate.endSec - candidate.startSec;
      if (
        stat.size === 0 ||
        meta.duration < Math.max(3, expectedDuration * 0.7) ||
        meta.duration > expectedDuration + 5 ||
        !meta.hasAudio ||
        meta.width < 1 ||
        meta.height < 1
      ) {
        rejected.push({ title: candidate.title, reason: 'Pemeriksaan teknis gagal: video kosong, terlalu pendek, atau tidak memiliki audio/video.' });
        continue;
      }

      const qc = await runSpawn(job, 'ffmpeg', [
        '-hide_banner', '-nostats', '-i', candidate.filePath,
        '-vf', 'blackdetect=d=2:pix_th=0.1',
        '-af', 'silencedetect=n=-50dB:d=2',
        '-f', 'null', '-',
      ]);
      if (qc.code !== 0) {
        rejected.push({ title: candidate.title, reason: 'Pemeriksaan teknis gagal: klip tidak dapat didekode FFmpeg.' });
        continue;
      }

      const maxFilterDuration = (text, pattern) => {
        const matches = String(text || '').match(pattern) || [];
        return matches.reduce((max, entry) => Math.max(max, Number(entry.split(':').pop()) || 0), 0);
      };
      if (maxFilterDuration(qc.stderr, /black_duration:[0-9.]+/g) >= meta.duration * 0.9) {
        rejected.push({ title: candidate.title, reason: 'Pemeriksaan teknis gagal: hampir seluruh klip berupa frame hitam.' });
        continue;
      }
      if (maxFilterDuration(qc.stderr, /silence_duration:[0-9.]+/g) >= meta.duration * 0.9) {
        rejected.push({ title: candidate.title, reason: 'Pemeriksaan teknis gagal: hampir seluruh klip tidak memiliki suara.' });
        continue;
      }

      const frames = [];
      let frameFailed = false;
      for (let frameIndex = 0; frameIndex < 3; frameIndex++) {
        const at = Math.min(meta.duration - 0.05, Math.max(0.05, meta.duration * [0.2, 0.5, 0.8][frameIndex]));
        const framePath = path.join(TEMP_DIR, `${job.id}-${candidate.id}-frame-${frameIndex + 1}.jpg`);
        tempToClean.push(framePath);
        const frameResult = await runSpawn(job, 'ffmpeg', [
          '-y', '-v', 'error', '-ss', String(at), '-i', candidate.filePath,
          '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '5', framePath,
        ]);
        if (frameResult.code !== 0 || !fs.existsSync(framePath)) {
          frameFailed = true;
          break;
        }
        frames.push({
          mimeType: 'image/jpeg',
          data: fs.readFileSync(framePath).toString('base64'),
        });
      }
      if (frameFailed || frames.length !== 3) {
        rejected.push({ title: candidate.title, reason: 'Pemeriksaan visual gagal: frame klip tidak dapat dibaca.' });
        continue;
      }
      reviewCandidates.push({ ...candidate, frames });
    }

    if (!reviewCandidates.length) {
      throw new Error(`Tidak ada kandidat yang lolos pemeriksaan teknis. ${rejected.map((item) => item.reason).join(' ')}`);
    }

    job.stage = 'quality';
    job.percent = 55;
    job.message = 'Gemini sedang menilai sampel visual semua kandidat...';
    const reviews = await aiFinder.reviewClipCandidatesWithGemini({
      rootDir: ROOT_DIR,
      userApiKey,
      userModel,
      sourceUrl: url,
      candidates: reviewCandidates,
    });
    const reviewById = new Map(reviews.map((review) => [review.id, review]));
    const approved = [];
    for (const candidate of reviewCandidates) {
      const review = reviewById.get(candidate.id);
      if (!review || !review.approved || review.score < 70) {
        rejected.push({
          title: candidate.title,
          reason: review ? review.reason || `QC Gemini ${review.score}/100 tidak lolos.` : 'Gemini tidak mengembalikan hasil QC untuk kandidat ini.',
        });
        continue;
      }
      candidate.qcScore = review.score;
      candidate.qcReason = review.reason;
      approved.push(candidate);
    }
    approved.sort((a, b) => b.qcScore - a.qcScore);
    if (!approved.length) {
      throw new Error(`Tidak ada momen yang lolos QC visual Gemini. ${rejected.map((item) => item.reason).join(' ')}`);
    }

    const rendered = [];
    for (const candidate of approved) {
      if (job.cancelled) throw new Error('Dibatalkan pengguna.');
      if (rendered.length >= targetCount) break;
      job.status = 'running';
      job.result = null;
      job.stage = 'render';
      job.percent = 60 + Math.round((rendered.length / targetCount) * 35);
      job.message = `Mengedit kandidat lolos QC ${rendered.length + 1}/${Math.min(targetCount, approved.length)}...`;
      const aiMeta = {
        fromAi: true,
        title: candidate.title,
        caption: candidate.caption,
        reason: candidate.reason,
        badge: candidate.badge,
        isGold: candidate.isGold,
        start: candidate.start,
        end: candidate.end,
        type: candidate.type,
        hook: candidate.hook,
        hashtags: candidate.hashtags,
        campaign_match: candidate.campaign_match,
        qc_note: `Lolos QC teknis dan visual Gemini (${candidate.qcScore}/100): ${candidate.qcReason}`,
      };
      try {
        await processClipJob(job, {
          ...cfg,
          _candidateBatchRender: true,
          start: '',
          end: '',
          title: `${candidate.title.slice(0, 26)}-${rendered.length + 1}`,
          aiMeta,
        }, candidate.filePath);
        if (job.result) rendered.push(job.result);
      } catch (err) {
        if (job.cancelled) throw err;
        rejected.push({ title: candidate.title, reason: `Render gagal: ${err.message}` });
      }
      job.status = 'running';
      job.result = null;
    }

    if (!rendered.length) {
      throw new Error('Kandidat lolos QC, tetapi tidak ada klip yang berhasil dirender.');
    }

    job.status = 'done';
    job.stage = 'done';
    job.percent = 100;
    job.message = `${rendered.length} klip selesai setelah QC (${approved.length} kandidat lolos; ${rejected.length} dilewati).`;
    job.result = {
      clips: rendered,
      requestedCount: targetCount,
      approvedCount: approved.length,
      rejected,
    };
  } finally {
    cleanupTempFiles(tempToClean);
    for (const prefix of tempPrefixes) cleanupTempPrefix(prefix);
  }
}

function safeDecodeParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://localhost:${PORT}`);
  const pathname = reqUrl.pathname;

  try {
    if (req.method === 'GET' && pathname.startsWith('/icon/')) {
      const name = safeDecodeParam(pathname.slice('/icon/'.length));
      if (!name || name !== 'Logo Pita L-C Berkilau.png') {
        return sendJson(res, 404, { ok: false, error: 'Ikon tidak ditemukan.' });
      }
      const full = safeResolveIn(ICON_DIR, name);
      if (!full || !fs.existsSync(full)) {
        return sendJson(res, 404, { ok: false, error: 'Ikon tidak ditemukan.' });
      }
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=86400',
        'X-Content-Type-Options': 'nosniff',
      });
      return pipeFileStream(res, full);
    }

    if (req.method === 'GET' && pathname.startsWith('/fonts/')) {
      const name = safeDecodeParam(pathname.slice('/fonts/'.length));
      if (!name || name !== path.basename(name) || !/\.(ttf|otf)$/i.test(name)) {
        return sendJson(res, 400, { ok: false, error: 'Nama file font tidak valid.' });
      }
      const full = safeResolveIn(FONTS_DIR, name);
      if (!full) return sendJson(res, 400, { ok: false, error: 'Nama file font tidak valid.' });
      fs.stat(full, (err, stat) => {
        if (err || !stat.isFile()) return sendJson(res, 404, { ok: false, error: 'File font tidak ditemukan.' });
        res.writeHead(200, {
          'Content-Type': /\.otf$/i.test(name) ? 'font/otf' : 'font/ttf',
          'Content-Length': stat.size,
          'Cache-Control': 'public, max-age=86400',
          'X-Content-Type-Options': 'nosniff',
        });
        fs.createReadStream(full).pipe(res);
      });
      return;
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/dashboard.html')) {
      fs.readFile(DASHBOARD_PATH, (err, html) => {
        if (err) {
          sendJson(res, 500, { ok: false, error: 'dashboard.html tidak ditemukan.' });
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(html);
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/info') {
      const localModel = aiFinder.getLocalModelConfig(ROOT_DIR);
      const localMissing = [];
      if (!localModel.modelFound) localMissing.push('model GGUF belum ditemukan');
      if (!localModel.runnerFound) localMissing.push('llama-cli belum ditemukan');
      sendJson(res, 200, {
        ok: true,
        port: PORT,
        localUrl: `http://localhost:${PORT}`,
        lanUrls: getLanUrls(),
        ffmpegOk: TOOLS.ffmpegOk,
        ffmpegVersion: TOOLS.ffmpegVersion,
        libassOk: TOOLS.libassOk,
        ffprobeOk: TOOLS.ffprobeOk,
        ytdlpLabel: TOOLS.ytdlp ? `${TOOLS.ytdlp.label} (${TOOLS.ytdlp.version})` : null,
        pythonOk: Boolean(TOOLS.pythonCmd),
        hasVenv: TOOLS.hasVenv,
        hasEnvKey: aiFinder.getAiConfig(ROOT_DIR).hasApiKey,
        localAi: {
          ready: localModel.modelFound && localModel.runnerFound,
          model: path.basename(localModel.modelPath),
          message: localMissing.join(' dan '),
        },
        maxScanSeconds: aiFinder.getMaxScanSeconds(ROOT_DIR, MAX_SCAN_SECONDS),
        fonts: listCustomFonts(),
        uploads: listVideoFiles(UPLOADS_DIR, false),
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/ai-config') {
      const envCfg = aiFinder.getAiConfig(ROOT_DIR);
      return sendJson(res, 200, {
        hasServerKey: Boolean(envCfg.hasApiKey),
        model: String(envCfg.modelOverride || process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim().replace(/^models\//, ''),
        maxScanSeconds: aiFinder.getMaxScanSeconds(ROOT_DIR, MAX_SCAN_SECONDS),
      });
    }

    if (req.method === 'POST' && pathname === '/api/ai/build-prompt') {
      try {
        const body = await readJsonBody(req);
        const transcriptText = String(body.transcript || '').trim();
        if (!transcriptText) {
          return sendJson(res, 400, { ok: false, error: 'Transkrip masih kosong.' });
        }
        const scanLimit = aiFinder.getMaxScanSeconds(ROOT_DIR, body.maxScanSeconds || MAX_SCAN_SECONDS);
        const prompt = aiFinder.buildHighlightPrompt(
          transcriptText,
          body.maxClips || 5,
          body.focusHint || '',
          Number(body.durationSec) || 0,
          body.campaignBrief || '',
          {
            rootDir: ROOT_DIR,
            maxScanSeconds: scanLimit,
            minDur: body.minDur || 20,
            maxDur: body.maxDur || 75,
            sourceUrl: body.sourceUrl || body.url || '',
          }
        );
        return sendJson(res, 200, { ok: true, prompt, maxScanSeconds: scanLimit });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/api/ai/analyze') {
      if (!geminiHelper) {
        return sendJson(res, 501, { ok: false, error: 'gemini-helper.js tidak tersedia.' });
      }
      try {
        const body = await readJsonBody(req);
        const mode = body.mode === 'manual' ? 'manual' : 'api';
        const campaignBrief = String(body.campaignBrief || '').trim();
        const scanLimit = aiFinder.getMaxScanSeconds(ROOT_DIR, body.maxScanSeconds || MAX_SCAN_SECONDS);
        const durationSec = Number(body.durationSec) || 0;

        if (mode === 'manual') {
          const clips = geminiHelper.parseGeminiJson(body.manualOutput || '', {
            maxScanSeconds: scanLimit,
            durationSec,
            hasBrief: Boolean(campaignBrief),
          });
          return sendJson(res, 200, {
            ok: true,
            mode: 'manual',
            briefApplied: Boolean(campaignBrief),
            clips,
          });
        }

        const transcriptText = String(body.transcript || '').trim();
        if (!transcriptText) {
          return sendJson(res, 400, { ok: false, error: 'Transkrip dari Whisper/yt-dlp masih kosong.' });
        }

        const userApiKey = String(body.userApiKey || body.apiKey || '').trim();
        const aiCfg = aiFinder.getAiConfig(ROOT_DIR, userApiKey, body.model || '');
        if (!aiCfg.hasApiKey) {
          return sendJson(res, 401, {
            ok: false,
            code: 'NO_API_KEY',
            error: 'API Key belum diatur. Isi di kotak API Key, simpan ke .env, atau pindah ke Mode Manual.',
          });
        }

        const result = await aiFinder.findHighlightsWithGemini({
          rootDir: ROOT_DIR,
          userApiKey,
          userModel: body.model || '',
          transcript: transcriptText,
          sourceUrl: body.sourceUrl || body.url || '',
          campaignBrief,
          focusHint: body.focusHint || '',
          maxClips: body.maxClips || 5,
          minDur: body.minDur || 20,
          maxDur: body.maxDur || 75,
          durationSec,
          maxScanSeconds: scanLimit,
        });

        return sendJson(res, 200, {
          ok: true,
          mode: 'api',
          model: result.model,
          briefApplied: Boolean(result.briefApplied),
          clips: result.clips,
        });
      } catch (err) {
        const statusCode = err.code === 'NO_API_KEY' ? 401 : (err.statusCode === 503 ? 503 : 500);
        return sendJson(res, statusCode, {
          ok: false,
          code: err.code || 'AI_ERROR',
          error: err.message,
        });
      }
    }

    if (req.method === 'GET' && pathname === '/api/ai-status') {
      const envCfg = aiFinder.getAiConfig(ROOT_DIR);
      return sendJson(res, 200, {
        ok: true,
        hasEnvKey: envCfg.hasApiKey,
        maxScanSeconds: aiFinder.getMaxScanSeconds(ROOT_DIR, MAX_SCAN_SECONDS),
      });
    }

    if (req.method === 'POST' && pathname === '/api/ai-key-check') {
      try {
        const body = await readJsonBody(req);
        const suppliedKey = String(body.apiKey || body.userApiKey || '').trim();
        const cfg = aiFinder.getAiConfig(ROOT_DIR, suppliedKey, body.model || '');
        if (!cfg.hasApiKey) {
          return sendJson(res, 401, {
            ok: false,
            code: 'NO_API_KEY',
            error: 'API key kosong. Tempel key dari Google AI Studio terlebih dahulu.',
          });
        }

        const models = await aiFinder.resolveGeminiModels(cfg.apiKey, cfg.modelOverride, { allowFallback: false });
        return sendJson(res, 200, {
          ok: true,
          model: models[0],
          modelCount: models.length,
          message: `API key diterima. Model ${models[0]} siap digunakan.`,
        });
      } catch (err) {
        return sendJson(res, err.statusCode || 502, {
          ok: false,
          code: err.code || 'GEMINI_KEY_CHECK_FAILED',
          error: err.message || 'Pemeriksaan API key gagal.',
        });
      }
    }

    if (req.method === 'POST' && pathname === '/api/ai-start') {
      const body = await readJsonBody(req);
      const id = `ai-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const aiJob = {
        id,
        status: 'running',
        percent: 5,
        message: 'Memulai analisis...',
        logs: [],
        result: null,
        error: null,
        cancelled: false,
        proc: null,
        createdAt: Date.now(),
      };
      aiJobs.set(id, aiJob);
      if (aiJobs.size > 20) {
        const oldestKey = aiJobs.keys().next().value;
        const oldest = aiJobs.get(oldestKey);
        if (oldest && oldest.status !== 'running') aiJobs.delete(oldestKey);
      }

      processAiJob(aiJob, body).catch((err) => {
        aiJob.status = aiJob.cancelled ? 'cancelled' : 'error';
        aiJob.error = err.message || String(err);
        aiJob.message = aiJob.error;
        pushLog(aiJob, aiJob.error);
      });

      return sendJson(res, 200, { ok: true, jobId: id });
    }

    if (req.method === 'GET' && pathname.startsWith('/api/ai-job/')) {
      const id = pathname.slice('/api/ai-job/'.length);
      const aiJob = aiJobs.get(id);
      if (!aiJob) return sendJson(res, 404, { ok: false, error: 'Tugas AI tidak ditemukan.' });
      return sendJson(res, 200, {
        ok: true,
        job: {
          id: aiJob.id,
          status: aiJob.status,
          percent: aiJob.percent,
          message: aiJob.message,
          logs: aiJob.logs,
          result: aiJob.result,
          error: aiJob.error,
        },
      });
    }

    if (req.method === 'POST' && pathname.startsWith('/api/ai-cancel/')) {
      const id = pathname.slice('/api/ai-cancel/'.length);
      const aiJob = aiJobs.get(id);
      if (!aiJob) return sendJson(res, 404, { ok: false, error: 'Tugas AI tidak ditemukan.' });
      aiJob.cancelled = true;
      aiJob.status = 'cancelled';
      aiJob.message = 'Membatalkan analisis AI...';
      killProcTree(aiJob.proc);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/outputs') {
      sendJson(res, 200, { ok: true, files: listVideoFiles(OUTPUT_DIR, true) });
      return;
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/output/')) {
      const name = safeDecodeParam(pathname.slice('/api/output/'.length));
      const full = safeResolveIn(OUTPUT_DIR, name);
      if (!full || !fs.existsSync(full)) return sendJson(res, 404, { ok: false, error: 'File tidak ada.' });
      fs.unlinkSync(full);
      deleteOutputMeta(name);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/api/uploads') {
      sendJson(res, 200, { ok: true, files: listVideoFiles(UPLOADS_DIR, false) });
      return;
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/upload/')) {
      const name = safeDecodeParam(pathname.slice('/api/upload/'.length));
      const full = safeResolveIn(UPLOADS_DIR, name);
      if (!full || !fs.existsSync(full)) return sendJson(res, 404, { ok: false, error: 'File tidak ada.' });
      fs.unlinkSync(full);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/upload') {
      const rawHeader = req.headers['x-file-name'] || 'video.mp4';
      const decoded = safeDecodeParam(String(rawHeader)) || String(rawHeader);
      const savedName = `${Date.now().toString(36)}-${sanitizeFileName(decoded)}`;
      const destPath = path.join(UPLOADS_DIR, savedName);

      const ws = fs.createWriteStream(destPath);
      let written = 0;
      let aborted = false;

      req.on('data', (chunk) => { written += chunk.length; });
      req.on('aborted', () => {
        aborted = true;
        ws.destroy();
        try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch {}
      });
      req.pipe(ws);
      ws.on('finish', () => {
        if (aborted) return;
        sendJson(res, 200, { ok: true, file: { name: savedName, size: written, mtime: Date.now() } });
      });
      ws.on('error', (err) => {
        try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch {}
        sendJson(res, 500, { ok: false, error: `Upload gagal: ${err.message}` });
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/clip') {
      if (!TOOLS.ffmpegOk) {
        return sendJson(res, 500, { ok: false, error: 'FFmpeg tidak terdeteksi di sistem.' });
      }
      const cfg = await readJsonBody(req);
      const validBlurFgRatios = new Set(['asli', '4:3', '1:1', '4:5']);
      cfg.blurFgRatio = validBlurFgRatios.has(cfg.blurFgRatio) ? cfg.blurFgRatio : 'asli';
      const validCamPositions = new Set(['auto', 'top-left', 'top-right', 'bottom-left', 'bottom-right']);
      cfg.camPosition = validCamPositions.has(cfg.camPosition) ? cfg.camPosition : 'auto';
      const requestedCamZoom = Number(cfg.camZoom);
      cfg.camZoom = Number.isFinite(requestedCamZoom) && requestedCamZoom >= 1 && requestedCamZoom <= 2
        ? requestedCamZoom : 1;
      const hasCandidateMoments = Array.isArray(cfg.candidateMoments) && cfg.candidateMoments.length > 0;
      if (cfg.sourceType !== 'upload' && !hasCandidateMoments) {
        const hasStart = Boolean(String(cfg.start || '').trim());
        const hasEnd = Boolean(String(cfg.end || '').trim());
        if (!hasStart || !hasEnd) {
          return sendJson(res, 400, {
            ok: false,
            error: 'Untuk link YouTube, isi waktu mulai dan selesai agar sistem hanya mengunduh segmen klip. Video penuh tidak diunduh.',
          });
        }
      }
      const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const job = {
        id,
        status: 'running',
        stage: 'init',
        percent: 2,
        message: 'Memulai proses klip...',
        logs: [],
        result: null,
        error: null,
        cancelled: false,
        proc: null,
        createdAt: Date.now(),
      };
      jobs.set(id, job);

      if (jobs.size > 25) {
        const oldestKey = jobs.keys().next().value;
        const oldest = jobs.get(oldestKey);
        if (oldest && oldest.status !== 'running') jobs.delete(oldestKey);
      }

      const processJob = hasCandidateMoments
        ? processAiClipCandidates(job, cfg)
        : processClipJob(job, cfg);
      processJob.catch((err) => {
        job.status = job.cancelled ? 'cancelled' : 'error';
        job.stage = job.status;
        job.error = err.message || String(err);
        job.message = job.error;
        pushLog(job, `ERROR: ${job.error}`);
      });

      return sendJson(res, 200, { ok: true, jobId: id });
    }

    if (req.method === 'GET' && pathname.startsWith('/api/job/')) {
      const id = pathname.slice('/api/job/'.length);
      const job = jobs.get(id);
      if (!job) return sendJson(res, 404, { ok: false, error: 'Job tidak ditemukan.' });
      return sendJson(res, 200, {
        ok: true,
        job: {
          id: job.id,
          status: job.status,
          stage: job.stage,
          percent: job.percent,
          message: job.message,
          logs: job.logs,
          result: job.result,
          error: job.error,
        },
      });
    }

    if (req.method === 'POST' && pathname.startsWith('/api/cancel/')) {
      const id = pathname.slice('/api/cancel/'.length);
      const job = jobs.get(id);
      if (!job) return sendJson(res, 404, { ok: false, error: 'Job tidak ditemukan.' });
      job.cancelled = true;
      job.status = 'cancelled';
      job.message = 'Membatalkan proses...';
      killProcTree(job.proc);
      return sendJson(res, 200, { ok: true });
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/output/')) {
      const name = safeDecodeParam(pathname.slice('/output/'.length));
      const full = safeResolveIn(OUTPUT_DIR, name);
      if (!full) return sendJson(res, 400, { ok: false, error: 'Nama file tidak valid.' });
      return serveMediaWithRange(req, res, full, false);
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/api/download/')) {
      const name = safeDecodeParam(pathname.slice('/api/download/'.length));
      const full = safeResolveIn(OUTPUT_DIR, name);
      if (!full) return sendJson(res, 400, { ok: false, error: 'Nama file tidak valid.' });
      return serveMediaWithRange(req, res, full, true);
    }

    sendJson(res, 404, { ok: false, error: 'Endpoint tidak ditemukan.' });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message || 'Terjadi kesalahan server.' });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[ERROR] Port ${PORT} sudah dipakai aplikasi lain. Tutup server lama dulu atau jalankan dengan PORT=8788.`);
  } else {
    console.error(`[ERROR] Server gagal jalan: ${err.message}`);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const aiBootCfg = aiFinder.getAiConfig(ROOT_DIR);
  console.log('');
  console.log('==============================================');
  console.log('  lingkaclips.ai SIAP BERJALAN');
  console.log('==============================================');
  console.log(`  Laptop  : http://localhost:${PORT}`);
  const lans = getLanUrls();
  if (lans.length) {
    for (const u of lans) console.log(`  HP/LAN  : ${u}`);
  } else {
    console.log('  HP/LAN  : Sambungkan Wi-Fi/hotspot yg sama');
  }
  console.log('----------------------------------------------');
  console.log(`  FFmpeg  : ${TOOLS.ffmpegOk ? 'OK' : 'MISSING'} | libass: ${TOOLS.libassOk ? 'OK' : 'MISSING'}`);
  console.log(`  yt-dlp  : ${TOOLS.ytdlp ? `${TOOLS.ytdlp.label} (${TOOLS.ytdlp.version})` : 'MISSING'}`);
  console.log(`  Python  : ${TOOLS.pythonCmd || 'MISSING'} ${TOOLS.hasVenv ? '(venv)' : '(global)'}`);
  console.log(`  AI Key  : ${aiBootCfg.hasApiKey ? `.env aktif` : 'Input lewat Web UI / .env'} (max ${MAX_SCAN_SECONDS}s)`);
  console.log('==============================================');
  console.log('  Tekan Ctrl+C untuk mematikan server.');
  console.log('');
});
