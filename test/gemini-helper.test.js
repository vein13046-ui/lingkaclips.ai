'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const https = require('node:https');
const { afterEach, test } = require('node:test');
const {
  buildCampaignPrompt,
  buildLocalMomentCandidates,
  buildLocalMomentPrompt,
  callGeminiHttps,
  extractLastJsonObject,
  parseGeminiJson,
  parseLocalMomentChoice,
} = require('../gemini-helper');

const originalRequest = https.request;

afterEach(() => {
  https.request = originalRequest;
});

function mockGeminiResponses(responses) {
  const requestedPaths = [];
  https.request = (options, callback) => {
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.write = () => {};
    req.end = () => {
      requestedPaths.push(options.path);
      const next = responses.shift();
      const res = new EventEmitter();
      res.statusCode = next.statusCode;
      res.headers = { 'retry-after': next.retryAfter || '' };
      callback(res);
      process.nextTick(() => {
        res.emit('data', Buffer.from(next.body));
        res.emit('end');
      });
    };
    return req;
  };
  return requestedPaths;
}

test('uses timestamp placeholders in the output schema instead of unrelated example times', () => {
  const prompt = buildCampaignPrompt({
    transcriptText: '[00:00:10] Pembahasan penting.',
    maxClips: 1,
    durationSec: 60,
    maxScanSeconds: 60,
  });

  assert.match(prompt, /"start": "HH:MM:SS"/);
  assert.match(prompt, /"end": "HH:MM:SS"/);
  assert.doesNotMatch(prompt, /"start": "00:02:15"/);
  assert.doesNotMatch(prompt, /"end": "00:03:05"/);
});

test('rejects a local moment that spans longer than the configured clip duration', () => {
  assert.throws(
    () => parseGeminiJson(
      '{"clips":[{"start":"00:00:00","end":"00:58:07","title":"Seluruh video"}]}',
      { durationSec: 3487, maxClipDuration: 75 }
    ),
    /rentang terlalu panjang \(3487 detik\).*Batas klip 75 detik/
  );
});

test('local moment selection maps an ID to a bounded subtitle segment', () => {
  const candidates = buildLocalMomentCandidates([
    '[00:00:00] Pembukaan video.',
    '[00:00:20] Cerita menarik pertama.',
    '[00:01:00] Pertanyaan kedua.',
    '[00:01:20] Jawaban penting.',
    '[00:02:00] Penutup singkat.',
  ].join('\n'), { durationSec: 140 });

  const prompt = buildLocalMomentPrompt(candidates);
  const choice = parseLocalMomentChoice('{"candidate_id":2,"title":"Jawaban penting"}', candidates);

  assert.match(prompt, /candidate_id/);
  assert.equal(choice.start, '00:01:00');
  assert.equal(choice.end, '00:02:00');
  assert.equal(choice.duration, 60);
  assert.ok(candidates.every((candidate) => candidate.duration <= 60));
});

test('local moment parser reads the final JSON after llama.cpp echoes its prompt', () => {
  const candidates = [
    { id: 1, startSec: 0, endSec: 60, duration: 60 },
    { id: 2, startSec: 60, endSec: 120, duration: 60 },
  ];
  const output = [
    'llama.cpp output',
    'Format: {"candidate_id": 1, "title": "judul singkat", "reason": "alasan singkat"}',
    'Generated result:',
    '{"candidate_id":2,"title":"Momen pilihan","reason":"Isi utama"}',
  ].join('\n');

  assert.equal(extractLastJsonObject(output).candidate_id, 2);
  assert.equal(parseLocalMomentChoice(output, candidates).start, '00:01:00');
});

test('switches to an available alternate model after repeated 503 responses', async () => {
  const requestedPaths = mockGeminiResponses([
    { statusCode: 503, body: '{"error":"busy"}', retryAfter: '0' },
    { statusCode: 503, body: '{"error":"busy"}', retryAfter: '0' },
    {
      statusCode: 200,
      body: '{"candidates":[{"content":{"parts":[{"text":"{\\"clips\\":[]}"}]}}]}',
    },
  ]);

  const text = await callGeminiHttps({
    apiKey: 'test-key',
    model: 'gemini-primary-flash',
    fallbackModels: ['gemini-alternate-flash'],
    prompt: 'test prompt',
  });

  assert.equal(text, '{"clips":[]}');
  assert.equal(requestedPaths.length, 3);
  assert.match(requestedPaths[0], /gemini-primary-flash/);
  assert.match(requestedPaths[2], /gemini-alternate-flash/);
});

test('does not switch models for a 429 quota response', async () => {
  const requestedPaths = mockGeminiResponses([
    { statusCode: 429, body: '{"error":"quota"}' },
  ]);

  await assert.rejects(
    callGeminiHttps({
      apiKey: 'test-key',
      model: 'gemini-primary-flash',
      fallbackModels: ['gemini-alternate-flash'],
      prompt: 'test prompt',
    }),
    /Kuota API Gemini sedang habis/
  );
  assert.equal(requestedPaths.length, 1);
});

test('switches to the alternate model when the preferred model is no longer available', async () => {
  const requestedPaths = mockGeminiResponses([
    { statusCode: 404, body: '{"error":"model not found"}' },
    {
      statusCode: 200,
      body: '{"candidates":[{"content":{"parts":[{"text":"{\\"clips\\":[]}"}]}}]}',
    },
  ]);

  const text = await callGeminiHttps({
    apiKey: 'test-key',
    model: 'gemini-retired-model',
    fallbackModels: ['gemini-alternate-flash'],
    prompt: 'test prompt',
  });

  assert.equal(text, '{"clips":[]}');
  assert.equal(requestedPaths.length, 2);
  assert.match(requestedPaths[1], /gemini-alternate-flash/);
});
