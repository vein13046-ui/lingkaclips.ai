╔══════════════════════════════════════════════════════╗
║   MODUL SISTEM AI — lingkaclips.ai                   ║
║   Fokus: Mode API Key, AI Lokal, dan Manual          ║
╚══════════════════════════════════════════════════════╝

Direktori : C:\lingkaclips.ai
Stack     : Node.js (http, https, child_process),
            FFmpeg/ffprobe, yt-dlp, Python engine.py
            (Whisper), Gemini REST API (v1beta),
            llama.cpp CLI (opsional, lokal)
Server    : Host 0.0.0.0 | Port 8787 | Max body 5 MB

────────────────────────────────────────────────────────
1. ARSITEKTUR SATU JALUR (SINGLE SOURCE OF TRUTH)
────────────────────────────────────────────────────────
• server.js
  API server, antrean job asinkron (aiJobs), cache
  transkrip (transcriptCache), pemanggilan yt-dlp,
  FFmpeg & engine.py, serta simpan metadata hasil.

• ai_finder.js
  Koordinator: baca .env secara live, tarik subtitle
  online / olah output Whisper lokal, siapkan konfigurasi
  model GGUF lokal, dan pilih model Gemini.

• gemini-helper.js
  Inti AI (tanpa dependency npm eksternal): validasi
  key placeholder, potong jendela transkrip, rakit
  prompt kampanye, request HTTPS + retry, parser JSON.

• .env (wajib masuk .gitignore)
  GEMINI_API_KEY, GEMINI_MODEL, MAX_SCAN_SECONDS.
  Opsional lokal: LOCAL_LLM_MODEL_PATH, LLAMA_CLI_PATH.

• models/[model].gguf + llama-cli
  Analisis satu gold moment secara lokal. Default model:
  models/Qwen3-0.6B-Q4_K_M.gguf (sekitar 462 MiB, Apache-2.0).
  Runtime dicari pada
  models/llama-cli.exe, tools/llama-cli.exe, atau path
  yang ditentukan lewat LLAMA_CLI_PATH.

• engine.py
  Transkripsi audio lokal (Whisper: transcribe-text).
  Di server.js model dikunci ke "tiny" atau "base".

• meta/[nama_video].json
  Menyimpan metadata AI klip hasil render (judul,
  caption, hashtag, hook, badge, status campaign).

────────────────────────────────────────────────────────
2. PRA-PEMROSESAN TRANSKRIP (KEDUA MODE)
────────────────────────────────────────────────────────
Tahap analisis AI TIDAK mengunduh video penuh:

• Link Online (sourceType: "youtube")
  - yt-dlp pakai flag:
    --no-playlist --skip-download --write-sub
    --write-auto-sub --sub-format vtt (timeout 45 dtk)
  - Urutan bahasa: id → en
  - File .vtt dirapikan dari tag HTML/duplikasi rolling,
    dikelompokkan per 18 detik atau 240 karakter, lalu
    file .vtt sementara langsung dihapus di finally.
  - URL YouTube ikut dikirim ke Gemini sebagai konteks teks;
    pemilihan awal tetap berdasarkan transkrip, bukan karena
    Gemini menonton tautan tersebut.
  - Untuk link YouTube, tombol "Buat Klip Sekarang" dengan
    rentang kosong/tidak lengkap otomatis menjalankan AI untuk
    memilih timestamp. Endpoint render juga menolak request
    tanpa kandidat AI atau waktu mulai dan selesai; video penuh
    tidak diunduh. Rentang manual harus punya kedua batas.
  - Video lokal yang diunggah tetap dapat diproses seluruhnya
    jika rentang waktu tidak diisi.

• QC & Render Momen AI (mode API)
  - Untuk permintaan N klip, Gemini mengembalikan kandidat
    utama dan cadangan (target pool: min(15, N + max(2, N))).
  - Saat render, sistem mengambil segmen kandidat satu kali
    dengan yt-dlp --download-sections; kegagalan segmen tidak
    pernah memicu unduhan video penuh.
  - FFprobe/FFmpeg memeriksa durasi, stream audio/video,
    kemampuan decode, frame hitam, dan audio senyap.
  - Sistem mengambil 3 frame sampel per kandidat lolos teknis
    dan mengirim frame + metadata momen ke Gemini untuk QC
    visual (ambang lulus skor 70/100).
  - Kandidat teratas yang lolos QC dirender sesuai jumlah
    permintaan. Kandidat yang sama tidak diunduh ulang; bila
    kandidat lolos kurang dari target, hasil memuat jumlah
    yang tersedia dan laporan kandidat yang dilewati.
  - File segmen dan frame sementara dibersihkan setelah job.

• Video Lokal (sourceType: "upload")
  - probeVideo() cek durasi & keberadaan audio.
  - FFmpeg ekstrak audio mono 16 kHz PCM:
    -vn -ac 1 -ar 16000 -c:a pcm_s16le
  - Jika durasi > maxScanSeconds, FFmpeg tambah -t
    maxScanSeconds agar jam ke-2+ tidak ditranskrip.
  - Output JSON Whisper diubah jadi [HH:MM:SS] teks.

• Batas Scan & Panjang Prompt
  - filterTranscriptByWindow() membuang baris dengan
    timestamp >= maxScanSeconds (default 3600 dtk /
    01:00:00) dan memotong teks di 45.000 karakter.

• Cache Memori (transcriptCache — maks 20 entri)
  - Online : yt:{url}
  - Lokal  : up:{uploadFile}:{size}:{mtimeMs}:
             {whisperModel}:{language}:{maxScanSeconds}

────────────────────────────────────────────────────────
3. PERBANDINGAN: API KEY vs NON-API KEY
────────────────────────────────────────────────────────
[Aspek]            | [API Key]           | [AI Lokal]             | [Manual]
-------------------+---------------------+------------------------+------------------
Key wajib?         | Ya (UI atau .env)   | Tidak                   | Tidak
Eksekusi AI        | Gemini REST         | GGUF lewat llama.cpp    | Copy-paste
Koneksi eksternal  | Google API          | Tidak                   | AI eksternal user
Analisis momen     | Otomatis            | Otomatis, 1 gold moment | Hasil tempel
QC visual Gemini   | Ya                  | Tidak                   | Tidak

────────────────────────────────────────────────────────
4. ALUR MODE API KEY (mode: "api")
────────────────────────────────────────────────────────
1. Prioritas Key (getAiConfig + isValidApiKey)
   Menolak string kosong & "TEMPEL_API_KEY_KAMU_DI_SINI":
   a) userApiKey dari input browser (source: "user")
   b) GEMINI_API_KEY langsung dari file .env ("env")
   c) process.env.GEMINI_API_KEY ("env")
   Jika tidak ada ("none") → proses berhenti.

2. Tarik / Ambil Cache Transkrip (bagian 2).

3. Resolusi Model Otomatis (resolveGeminiModel)
   Urutan: userModel → GEMINI_MODEL (.env/process.env)
   → jika kosong, GET /v1beta/models (timeout 15 dtk,
   header x-goog-api-key), filter generateContent,
   kecualikan embedding/imagen/veo/tts/audio/robotics/
   computer-use/aqa/learnlm/nano/image.
   Skor prioritas:
   - Mengandung "flash"           : +100
   - Bukan preview/exp/thinking   : +30
   - Bukan "lite"                 : +10
   - Versi Gemini (versi × 5)
   Jika gagal (selain key invalid) → fallback ke
   "gemini-2.5-flash". Prefix "models/" dibersihkan.

4. Kirim Request (callGeminiHttps)
   POST /v1beta/models/{cleanModel}:generateContent
   Mengirim transkrip, URL YouTube sebagai konteks teks,
   brief dan opsi klip. Timeout 90 dtk | temperature 0.35.
   Percobaan 1 menyertakan responseMimeType:
   "application/json". Jika HTTP 400 (bukan
   API_KEY_INVALID), auto-retry 1× tanpa parameter itu.
   Error sementara HTTP 408/500/502/503/504 dicoba ulang
   maksimal 3× dengan jeda eksponensial atau Retry-After.
   Pada QC, retry memakai frame kandidat yang sudah diekstrak;
   segmen video tidak diunduh ulang.

5. Parsing & Hasil
   Momen utama ditampilkan di UI; kandidat tambahan disimpan
   sebagai cadangan untuk QC/render batch.

6. Pemeriksaan Kandidat Sebelum Edit
   Setiap segmen diunduh satu kali. FFmpeg memeriksa video,
   audio, decode, black frame dan silence; 3 frame sampel
   per kandidat dikirim ke Gemini untuk skor kualitas visual.
   Kandidat yang lolos dipilih sampai jumlah permintaan lalu
   diedit dari file lokal yang sama (tanpa unduh ulang).
   Request QC multimodal memakai model yang sama dan timeout
   180 dtk; jika API/model menolak gambar, job gagal eksplisit.

────────────────────────────────────────────────────────
5. ALUR MODE AI LOKAL DAN MANUAL (tanpa Gemini API)
────────────────────────────────────────────────────────
AI Lokal (mode: "local")
1. Memerlukan model GGUF dan llama-cli lokal; konfigurasi
   path dapat diberikan melalui LOCAL_LLM_MODEL_PATH dan
   LLAMA_CLI_PATH.
2. Sumber online hanya mengambil subtitle/transkrip.
   Video penuh tidak diunduh untuk analisis.
3. Model lokal memilih satu gold moment dari transkrip.
   Momen ditampilkan untuk dipilih sebelum render.
4. Render memakai timestamp terpilih; untuk YouTube yt-dlp
   hanya mengunduh segmen tersebut. Tidak ada Gemini API
   atau QC visual Gemini pada jalur lokal.

Manual (mode: "manual")
1. "Tarik Transkrip" mengambil transkrip dan menyusun prompt
   lengkap dengan aturan campaign, batas waktu, dan skema JSON.
2. Salin prompt ke AI eksternal secara manual, lalu tempel
   hasilnya ke kotak mode manual.
3. "Tampilkan Daftar Momen" mem-parsing hasil secara lokal:
   - Hapus code fence Markdown dan baca JSON bila tersedia.
   - Dukung array, {clips}, {moments}, dan objek tunggal.
   - Jika bukan JSON, baca baris waktu seperti
     "03:15 - 04:05 Judul".
4. Panel lama "Analisis Transkrip / JSON Campaign" sudah
   dihapus dari UI karena menduplikasi alur utama dan
   meminta transkrip ditempel secara terpisah.

────────────────────────────────────────────────────────
6. KONTRAK PROMPT, VALIDASI & METADATA KLIP
────────────────────────────────────────────────────────
• Parameter Utama
  - campaignBrief  : opsional, blok prioritas tertinggi
                     (terpisah, tidak digabung focusHint)
  - focusHint      : opsional, catatan fokus tambahan
  - maxClips       : 1–15 (default 1 di ai-start,
                     5 di build-prompt/analyze)
  - pool kandidat  : mode API memakai min(15, N + max(2, N))
                     kandidat untuk N klip yang diminta
  - minDur/maxDur  : default 20–75 dtk
                     (minDur >= 5, maxDur >= minDur + 5)
  - maxScanSeconds : default 3600 dtk (minimal 60 dtk)

• Validasi Output (parseGeminiJson)
  - Buang klip tanpa timestamp valid, startSec >= capEnd,
    atau durasi < 3 detik.
  - capEnd = min(ceil(durationSec), maxScanSeconds)
    bila durasi diketahui, selain itu maxScanSeconds.
  - endSec dipotong ke capEnd. Maksimal 15 klip.
  - Hashtag dipisah dari caption dan diberi awalan "#".

• Pengurutan & Aturan Badge
  - Dengan campaignBrief: urutkan campaign_match: true
    di atas → #1 cocok: "GOLD" (isGold: true), cocok
    berikutnya: "CAMPAIGN", tidak cocok: "FALLBACK"
    (isGold: false).
  - Tanpa campaignBrief: #1: "GOLD" (isGold: true),
    sisanya: "REKOMENDASI" (isGold: false).

• Field per Klip
  index, start (HH:MM:SS), end (HH:MM:SS), startSec,
  endSec, duration, title (<=75), type, hook,
  caption (<=1200), hashtags, campaign_match, badge,
  isGold, reason (<=260), qc_note (<=220; termasuk hasil
  QC visual saat render AI), createdAt.

────────────────────────────────────────────────────────
7. DAFTAR ENDPOINT AI (server.js)
────────────────────────────────────────────────────────
GET  /api/info            → Status tool, hasEnvKey,
                            localAi, maxScanSeconds
GET  /api/ai-status       → { ok, hasEnvKey,
                            maxScanSeconds }
GET  /api/ai-config       → { hasServerKey, model,
                            maxScanSeconds }
POST /api/ai-start        → Mulai job AI async (aiJobs,
                            maks 20) [api, local, manual]
GET  /api/ai-job/:id      → Polling status/progress/hasil
POST /api/ai-cancel/:id   → Batalkan job (killProcTree)
POST /api/clip            → Render klip; untuk kandidat AI
                            unduh segmen sekali, QC, lalu render
GET  /api/job/:id         → Polling proses clip/QC/render
POST /api/cancel/:id      → Batalkan clip/QC/render
POST /api/ai/build-prompt → Endpoint kompatibilitas untuk
                            merakit prompt dari transkrip
POST /api/ai/analyze      → Endpoint kompatibilitas untuk
                            parsing manualOutput atau panggil
                            Gemini; tidak dipakai UI utama

────────────────────────────────────────────────────────
8. KEAMANAN, ERROR & BATAS SISTEM
────────────────────────────────────────────────────────
• Keamanan
  - Nilai GEMINI_API_KEY tidak pernah dikirim ke UI.
  - Key dikirim lewat header x-goog-api-key (bukan URL).
  - Proses llama-cli lokal hanya menerima environment minimum,
    tanpa API key, dan dijalankan dalam mode offline.
  - QC visual AI mengirim 3 frame sampel per kandidat ke
    Gemini menggunakan API key yang sama.
  - File sementara (.vtt/.wav/.json/.mp4/.jpg/.ass) dibersihkan
    saat job selesai atau gagal.

• Pemetaan Error Utama
  - NO_API_KEY (401) : Key kosong/placeholder
  - 401/403/INVALID  : Key ditolak / belum aktif
  - 404              : Nama model tidak tersedia
  - 429              : Kuota/rate limit habis (pakai
                       mode manual atau tunggu)
  - Timeout          : 45s yt-dlp | 15s cek model |
                       90s Gemini | 600s model lokal
