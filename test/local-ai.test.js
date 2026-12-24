'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { afterEach, test } = require('node:test');
const { getLocalModelConfig, getLocalModelEnv } = require('../ai_finder');

const tempDirs = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolves local GGUF and llama.cpp paths without requiring Gemini settings', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingkaclips-local-ai-'));
  tempDirs.push(rootDir);
  fs.writeFileSync(
    path.join(rootDir, '.env'),
    'LOCAL_LLM_MODEL_PATH=models\\test.gguf\nLLAMA_CLI_PATH=tools\\llama-cli.exe\n',
    'utf8'
  );

  const config = getLocalModelConfig(rootDir);

  assert.equal(config.modelPath, path.join(rootDir, 'models', 'test.gguf'));
  assert.equal(config.runnerPath, path.join(rootDir, 'tools', 'llama-cli.exe'));
  assert.equal(config.modelFound, false);
  assert.equal(config.runnerFound, false);
});

test('uses the small Qwen3 GGUF as the default local model', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingkaclips-local-ai-'));
  tempDirs.push(rootDir);

  const config = getLocalModelConfig(rootDir);

  assert.equal(config.modelPath, path.join(rootDir, 'models', 'Qwen3-0.6B-Q4_K_M.gguf'));
  assert.equal(config.modelFound, false);
});

test('passes no API credentials into the offline model process', () => {
  const env = getLocalModelEnv({
    PATH: 'C:\\tools',
    SystemRoot: 'C:\\Windows',
    GEMINI_API_KEY: 'must-not-be-passed',
    GOOGLE_API_KEY: 'must-not-be-passed',
    OPENAI_API_KEY: 'must-not-be-passed',
    HF_TOKEN: 'must-not-be-passed',
  });

  assert.deepEqual(env, {
    PATH: 'C:\\tools',
    SystemRoot: 'C:\\Windows',
    LLAMA_ARG_OFFLINE: '1',
    HF_HUB_OFFLINE: '1',
  });
});
