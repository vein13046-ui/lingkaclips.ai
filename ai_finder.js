// C:\lingkaclips.ai\ai_finder.js
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const geminiHelper = require('./gemini-helper');

function readEnvFile(rootDir) {
  const env = {};
  if (!rootDir) return env;
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath)) return env;
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key) env[key] = val;
    }
  } catch {}
  return env;
}

function getAiConfig(rootDir, userApiKey = '', userModel = '') {
  const cleanUser = String(userApiKey || '').trim();
  const cleanUserModel = String(userModel || '').trim();
  if (geminiHelper.isValidApiKey(cleanUser)) {
    return {
      apiKey: cleanUser,
      hasApiKey: true,
      source: 'user',
      modelOverride: cleanUserModel,
    };
  }
  const fileEnv = readEnvFile(rootDir);
  const envKey = (fileEnv.GEMINI_API_KEY || process.env.GEMINI_API_KEY || '').trim();
  const envModel = (fileEnv.GEMINI_MODEL || process.env.GEMINI_MODEL || '').trim();
  const validEnv = geminiHelper.isValidApiKey(envKey);
  return {
    apiKey: validEnv ? envKey : '',
    hasApiKey: validEnv,
    source: validEnv ? 'env' : 'none',
    modelOverride: cleanUserModel || envModel,
  };
}

function getMaxScanSeconds(rootDir, overrideVal) {
  const n = Number(overrideVal);
  if (Number.isFinite(n) && n >= 60) return Math.floor(n);
  const fileEnv = readEnvFile(rootDir);
  const envN = Number(fileEnv.MAX_SCAN_SECONDS || process.env.MAX_SCAN_SECONDS);
  return Number.isFinite(envN) && envN >= 60 ? Math.floor(envN) : 3600;
}

function getLocalModelConfig(rootDir) {
  const fileEnv = readEnvFile(rootDir);
  const modelSetting = fileEnv.LOCAL_LLM_MODEL_PATH || process.env.LOCAL_LLM_MODEL_PATH;
  const runnerSetting = fileEnv.LLAMA_CLI_PATH || process.env.LLAMA_CLI_PATH;
  const configuredRunner = runnerSetting ? path.resolve(rootDir, runnerSetting) : '';
  const modelPath = path.resolve(
    rootDir,
    modelSetting || path.join('models', 'Qwen3-0.6B-Q4_K_M.gguf')
  );
  const runnerCandidates = [
    configuredRunner,
    path.join(rootDir, 'models', 'llama-cli.exe'),
    path.join(rootDir, 'tools', 'llama-cli.exe'),
    path.join(rootDir, 'llama-cli.exe'),
  ].filter(Boolean);
  let runnerPath = runnerCandidates.find((candidate) => fs.existsSync(candidate)) || '';

  return {
    modelPath,
    runnerPath: runnerPath || configuredRunner || path.join(rootDir, 'models', 'llama-cli.exe'),
    modelFound: fs.existsSync(modelPath),
    runnerFound: Boolean(runnerPath),
  };
}

function getLocalModelEnv(source = process.env) {
  const allowed = ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'HOME', 'LANG', 'LC_ALL'];
  const env = {};
  for (const name of allowed) {
    if (source[name] !== undefined) env[name] = source[name];
  }
  env.LLAMA_ARG_OFFLINE = '1';
  env.HF_HUB_OFFLINE = '1';
  return env;
}

function runCmd(cmd, args, timeoutMs = 45000) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const proc = spawn(cmd, args, { shell: false, windowsHide: true });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { proc.kill(); } catch {}
      resolve({ code: -1, stdout, stderr: stderr + '\nTimeout mengambil subtitle.' });
    }, timeoutMs);

    proc.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    proc.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    proc.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: err.message });
    });
    proc.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function decodeEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function groupPiecesToTranscript(pieces, maxSec) {
  const grouped = [];
  let curSec = 0;
  let curText = '';

  for (const p of pieces) {
    if (!p.text) continue;
    if (!curText) {
      curSec = p.sec;
      curText = p.text;
      continue;
    }
    const elapsed = p.sec - curSec;
    if (elapsed >= 18 || (curText.length + 1 + p.text.length) > 240) {
      grouped.push(`[${geminiHelper.formatSeconds(curSec)}] ${curText}`);
      curSec = p.sec;
      curText = p.text;
    } else {
      curText += ' ' + p.text;
    }
  }
  if (curText) grouped.push(`[${geminiHelper.formatSeconds(curSec)}] ${curText}`);

  const fullText = grouped.join('\n');
  return {
    transcript: fullText,
    lines: grouped.length,
    chars: fullText.length,
    durationSec: Math.round(maxSec || 0),
  };
}

function parseVttToTranscript(vttText) {
  const clean = String(vttText || '').replace(/^\uFEFF/, '');
  const blocks = clean.split(/\r?\n\s*\r?\n/);

  let prev1 = '';
  let prev2 = '';
  const pieces = [];
  let maxSec = 0;

  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines.length) continue;
    const tIdx = lines.findIndex((l) => l.includes('-->'));
    if (tIdx === -1) continue;

    const tm = /^((?:\d{1,2}:)?\d{2}:\d{2}[.,]\d{3})\s*-->/.exec(lines[tIdx]);
    if (!tm) continue;
    const startSec = geminiHelper.parseTimeToSeconds(tm[1]) || 0;
    if (startSec > maxSec) maxSec = startSec;

    for (let i = tIdx + 1; i < lines.length; i++) {
      let line = lines[i].replace(/<[^>]+>/g, '');
      line = decodeEntities(line).replace(/\s+/g, ' ').trim();
      if (!line) continue;
      if (line === prev1 || line === prev2) continue;

      let toAdd = line;
      if (prev1 && line.startsWith(prev1 + ' ')) {
        toAdd = line.slice(prev1.length).trim();
      }
      prev2 = prev1;
      prev1 = line;
      if (toAdd) pieces.push({ sec: startSec, text: toAdd });
    }
  }

  return groupPiecesToTranscript(pieces, maxSec);
}

function segmentsToTranscript(segments, durationSec = 0) {
  const pieces = [];
  let maxSec = Number(durationSec) || 0;
  for (const seg of segments || []) {
    const text = String(seg.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const st = Number(seg.start) || 0;
    const en = Number(seg.end) || st;
    if (en > maxSec) maxSec = en;
    pieces.push({ sec: st, text });
  }
  return groupPiecesToTranscript(pieces, maxSec);
}

function cleanupByPrefix(dir, basePrefix) {
  try {
    for (const f of fs.readdirSync(dir)) {
      if (f.startsWith(basePrefix)) {
        try { fs.unlinkSync(path.join(dir, f)); } catch {}
      }
    }
  } catch {}
}

async function fetchYoutubeTranscript(ytdlp, url, tempDir) {
  if (!ytdlp) {
    throw new Error('yt-dlp belum terdeteksi di server.');
  }
  if (!/^https?:\/\//i.test(String(url || '').trim())) {
    throw new Error('Link video tidak valid (harus diawali http:// atau https://).');
  }

  const basePrefix = `sub-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const outTpl = path.join(tempDir, `${basePrefix}.%(ext)s`);
  const langTries = ['id', 'en'];
  let foundFile = null;
  let foundLang = '';
  let lastErr = '';

  try {
    for (const lang of langTries) {
      const args = [
        ...ytdlp.prefix,
        '--no-playlist',
        '--skip-download',
        '--write-sub',
        '--write-auto-sub',
        '--sub-langs', lang,
        '--sub-format', 'vtt',
        '-o', outTpl,
        url,
      ];
      const r = await runCmd(ytdlp.cmd, args, 45000);
      if (r.stderr) lastErr = r.stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(' | ');

      const files = fs.readdirSync(tempDir)
        .filter((f) => f.startsWith(basePrefix) && f.endsWith('.vtt'))
        .sort((a, b) => fs.statSync(path.join(tempDir, b)).size - fs.statSync(path.join(tempDir, a)).size);

      if (files.length) {
        foundFile = path.join(tempDir, files[0]);
        foundLang = lang;
        break;
      }
    }

    if (!foundFile) {
      throw new Error(
        `Video online ini tidak punya subtitle otomatis/manual (id/en). Coba download videonya lalu pakai tab Video Lokal.${lastErr ? ` (${lastErr})` : ''}`
      );
    }

    const vttText = fs.readFileSync(foundFile, 'utf8');
    const parsed = parseVttToTranscript(vttText);
    if (!parsed.transcript) {
      throw new Error('File subtitle kosong / tidak terbaca.');
    }

    return { ...parsed, lang: foundLang };
  } finally {
    cleanupByPrefix(tempDir, basePrefix);
  }
}

function buildHighlightPrompt(transcript, maxClips = 1, focusHint = '', durationSec = 0, campaignBrief = '', opts = {}) {
  const maxScanSeconds = getMaxScanSeconds(opts.rootDir, opts.maxScanSeconds);
  return geminiHelper.buildCampaignPrompt({
    transcriptText: transcript,
    sourceUrl: opts.sourceUrl || '',
    campaignBrief,
    focusHint,
    maxClips,
    minDur: opts.minDur || 20,
    maxDur: opts.maxDur || 75,
    durationSec,
    maxScanSeconds,
  });
}

async function fetchWithTimeout(url, options, timeoutMs = 15000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function resolveGeminiModels(apiKey, override, { allowFallback = true } = {}) {
  const preferred = String(override || '').trim().replace(/^models\//, '');
  const fallbackCatalog = [
    'gemini-2.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-2.0-flash-lite',
    'gemini-2.0-flash',
    'gemini-2.5-pro',
  ];
  try {
    const models = [];
    let pageToken = '';
    for (let page = 0; page < 10; page++) {
      const url = new URL('https://generativelanguage.googleapis.com/v1beta/models');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const resp = await fetchWithTimeout(
        url.href,
        { method: 'GET', headers: { 'x-goog-api-key': apiKey } },
        15000
      );
      if (!resp.ok) {
        const t = await resp.text();
        if (resp.status === 400 || resp.status === 401 || resp.status === 403 || /API_KEY_INVALID/i.test(t)) {
          let detail = '';
          try {
            const parsed = JSON.parse(t);
            detail = String(parsed?.error?.message || '').trim();
          } catch {}
          const err = new Error(
            resp.status === 403
              ? `Google menolak akses API key (HTTP 403). Periksa pembatasan key/API Gemini di Google AI Studio. ${detail}`.trim()
              : `Google menolak API key (HTTP ${resp.status}). Periksa key dari Google AI Studio. ${detail}`.trim()
          );
          err.statusCode = resp.status;
          err.code = resp.status === 403 ? 'GEMINI_KEY_FORBIDDEN' : 'GEMINI_KEY_INVALID';
          throw err;
        }
        const err = new Error(`Gagal memeriksa model Gemini (HTTP ${resp.status}). ${t.slice(0, 240)}`.trim());
        err.statusCode = resp.status;
        err.code = 'GEMINI_MODEL_LIST_ERROR';
        throw err;
      }
      const data = await resp.json();
      models.push(...(Array.isArray(data.models) ? data.models : []));
      pageToken = String(data.nextPageToken || '');
      if (!pageToken) break;
    }

    const supportedModels = models.filter((m) => {
      const name = String(m.name || '');
      const methods = m.supportedGenerationMethods || [];
      if (!methods.includes('generateContent')) return false;
      if (!/^models\/gemini-/i.test(name)) return false;
      if (/preview|experimental|exp|thinking|embedding|imagen|veo|tts|audio|robotics|computer-use|aqa|learnlm|nano|image/i.test(name)) return false;
      return true;
    });

    supportedModels.sort((a, b) => {
      const rank = (name) => {
        if (/flash-lite/i.test(name)) return 0;
        if (/flash/i.test(name)) return 1;
        if (/pro/i.test(name)) return 2;
        return 3;
      };
      const rankDiff = rank(a.name) - rank(b.name);
      if (rankDiff) return rankDiff;
      const version = (name) => {
        const match = /gemini-(\d+(?:\.\d+)?)/i.exec(name);
        return match ? Number(match[1]) : 0;
      };
      return version(b.name) - version(a.name);
    });

    const available = [...new Set(supportedModels.map((m) => String(m.name).replace(/^models\//, '')))];
    const defaultModel = available.find((name) => /flash/i.test(name) && !/lite/i.test(name))
      || available[0]
      || fallbackCatalog[1];
    const primary = preferred || defaultModel;
    const fallbacks = [
      available.find((name) => /flash-lite/i.test(name)),
      available.find((name) => /flash/i.test(name) && !/lite/i.test(name) && name !== primary),
      available.find((name) => /pro/i.test(name)),
      ...available,
      ...fallbackCatalog.filter((name) => name !== primary),
    ].filter((name) => name && name !== primary);
    const alternates = [...new Set(fallbacks)];
    return [primary, ...alternates.slice(0, 5)];
  } catch (err) {
    if (/API Key Gemini tidak valid/i.test(err.message)) throw err;
    if (!allowFallback) throw err;
    const primary = preferred || fallbackCatalog[1];
    return [primary, ...fallbackCatalog.filter((name) => name !== primary)];
  }
}

async function findHighlightsWithGemini({
  rootDir,
  userApiKey,
  userModel,
  transcript,
  maxClips = 1,
  focusHint = '',
  campaignBrief = '',
  sourceUrl = '',
  durationSec = 0,
  minDur = 20,
  maxDur = 75,
  maxScanSeconds,
}) {
  const cfg = getAiConfig(rootDir, userApiKey, userModel);
  if (!cfg.hasApiKey) {
    throw new Error('Isi Gemini API Key dulu di kotak API Key untuk memakai deteksi AI otomatis.');
  }

  const scanLimit = getMaxScanSeconds(rootDir, maxScanSeconds);
  const prompt = geminiHelper.buildCampaignPrompt({
    transcriptText: transcript,
    sourceUrl,
    campaignBrief,
    focusHint,
    maxClips,
    minDur,
    maxDur,
    durationSec,
    maxScanSeconds: scanLimit,
  });

  const models = await resolveGeminiModels(cfg.apiKey, cfg.modelOverride);
  let modelName = models[0];
  const rawOut = await geminiHelper.callGeminiHttps({
    apiKey: cfg.apiKey,
    model: modelName,
    fallbackModels: models.slice(1),
    onModelUsed: (usedModel) => { modelName = usedModel; },
    prompt,
    timeoutMs: 90000,
  });

  const hasBrief = Boolean(String(campaignBrief || '').trim());
  const parsedClips = geminiHelper.parseGeminiJson(rawOut, {
    maxScanSeconds: scanLimit,
    durationSec,
    hasBrief,
  });
  const candidateLimit = Math.max(1, Math.min(15, Math.floor(Number(maxClips) || 1)));
  const clips = parsedClips.slice(0, candidateLimit);

  return { model: modelName, moments: clips, clips, prompt, briefApplied: hasBrief };
}

async function reviewClipCandidatesWithGemini({ rootDir, userApiKey, userModel, sourceUrl = '', candidates }) {
  const cfg = getAiConfig(rootDir, userApiKey, userModel);
  if (!cfg.hasApiKey) {
    throw new Error('Isi Gemini API Key untuk memeriksa kualitas visual klip.');
  }
  if (!Array.isArray(candidates) || !candidates.length) {
    throw new Error('Tidak ada kandidat klip untuk diperiksa Gemini.');
  }

  const imageParts = [];
  const candidateNotes = candidates.map((candidate) => {
    const candidateId = String(candidate.id || '');
    const frames = Array.isArray(candidate.frames) ? candidate.frames : [];
    for (let i = 0; i < frames.length; i++) {
      imageParts.push({
        label: `${candidateId}, frame ${i + 1} dari ${frames.length}.`,
        mimeType: frames[i].mimeType || 'image/jpeg',
        data: frames[i].data,
      });
    }
    return {
      id: candidateId,
      title: String(candidate.title || ''),
      reason: String(candidate.reason || ''),
      hook: String(candidate.hook || ''),
      expectedContext: String(candidate.caption || ''),
      frameCount: frames.length,
    };
  });

  const prompt = `Kamu adalah pemeriksa kualitas editorial klip pendek. Nilai setiap kandidat menggunakan metadata dan frame video yang dilampirkan.
URL sumber (identitas saja): ${String(sourceUrl || 'tidak tersedia')}
Kriteria:
- Tolak jika visual hitam/kosong/rusak, tidak relevan dengan judul/alasan, atau tidak layak sebagai klip pendek.
- Loloskan video percakapan biasa bila gambar cukup jelas dan sesuai konteks; jangan mensyaratkan banyak aksi.
- Frame hanya sampel gambar. Jangan mengarang isi audio, gerakan, atau kejadian yang tidak terlihat.
- Beri skor 0-100. "approved" hanya true jika skor minimal 70 dan visual cukup layak.
- Evaluasi semua kandidat secara terpisah. Kembalikan setiap id tepat satu kali.
Balas hanya JSON valid:
{"reviews":[{"id":"candidate-1","approved":true,"score":85,"reason":"alasan singkat"}]}

Data kandidat:
${JSON.stringify(candidateNotes)}`;

  const models = await resolveGeminiModels(cfg.apiKey, cfg.modelOverride);
  const rawOut = await geminiHelper.callGeminiHttps({
    apiKey: cfg.apiKey,
    model: models[0],
    fallbackModels: models.slice(1),
    prompt,
    imageParts,
    timeoutMs: 180000,
  });
  const parsed = geminiHelper.extractJsonObject(rawOut);
  if (!parsed || !Array.isArray(parsed.reviews)) {
    throw new Error('Gemini mengembalikan format pemeriksaan kualitas yang tidak valid.');
  }
  return parsed.reviews.map((review) => ({
    id: String(review.id || ''),
    approved: review.approved === true,
    score: Math.max(0, Math.min(100, Number(review.score) || 0)),
    reason: String(review.reason || '').trim().slice(0, 240),
  }));
}

module.exports = {
  getAiConfig,
  getMaxScanSeconds,
  getLocalModelConfig,
  getLocalModelEnv,
  resolveGeminiModels,
  fetchYoutubeTranscript,
  segmentsToTranscript,
  buildHighlightPrompt,
  findHighlightsWithGemini,
  reviewClipCandidatesWithGemini,
};
