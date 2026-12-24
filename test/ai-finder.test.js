'use strict';

const assert = require('node:assert/strict');
const { afterEach, test } = require('node:test');
const { resolveGeminiModels } = require('../ai_finder');

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
});

test('discovers paginated stable Gemini models and includes non-Flash fallbacks', async () => {
  const requestedUrls = [];
  global.fetch = async (url) => {
    requestedUrls.push(String(url));
    if (requestedUrls.length === 1) {
      return new Response(JSON.stringify({
        models: [
          { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-preview-flash', supportedGenerationMethods: ['generateContent'] },
        ],
        nextPageToken: 'next-page',
      }), { status: 200 });
    }
    return new Response(JSON.stringify({
      models: [
        { name: 'models/gemini-2.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['generateContent'] },
      ],
    }), { status: 200 });
  };

  const models = await resolveGeminiModels('test-key');

  assert.equal(requestedUrls.length, 2);
  assert.match(requestedUrls[1], /pageToken=next-page/);
  assert.deepEqual(models.slice(0, 3), [
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.5-pro',
  ]);
  assert.equal(models.some((name) => /preview|embedding/i.test(name)), false);
});
