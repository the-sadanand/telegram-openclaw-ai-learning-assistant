import test from 'node:test';
import assert from 'node:assert/strict';
import axios from 'axios';

process.env.AI_PROVIDER = 'groq';
process.env.GROQ_API_KEY = 'test-groq-key';
process.env.GROQ_MODEL = 'openai/gpt-oss-120b';
process.env.GEMINI_API_KEY = 'test-gemini-key';
process.env.GEMINI_MODEL = 'gemini-3.5-flash-lite';

const { queryAI, getAIStatus } = await import('../lib/gemini.js?provider-tests');

function response(config, data, status = 200) {
  return { config, data, status, statusText: 'OK', headers: {} };
}

test('uses Groq as the primary provider', async () => {
  const original = axios.defaults.adapter;
  const requests = [];
  axios.defaults.adapter = async config => {
    requests.push(config.url);
    return response(config, { choices: [{ message: { content: 'Groq response' } }] });
  };
  try {
    assert.equal(await queryAI('hello'), 'Groq response');
    assert.match(requests[0], /api\.groq\.com\/openai\/v1\/chat\/completions$/);
    assert.equal(requests.length, 1);
  } finally {
    axios.defaults.adapter = original;
  }
});

test('falls back to Gemini when Groq fails', async () => {
  const original = axios.defaults.adapter;
  const requests = [];
  axios.defaults.adapter = async config => {
    requests.push(config.url);
    if (config.url.includes('api.groq.com')) {
      const error = new Error('Groq unavailable');
      error.config = config;
      error.response = { status: 401, data: { error: { message: 'invalid key' } }, headers: {}, config };
      throw error;
    }
    return response(config, { candidates: [{ content: { parts: [{ text: 'Gemini fallback response' }] } }] });
  };
  try {
    assert.equal(await queryAI('hello'), 'Gemini fallback response');
    assert.equal(requests.length, 2);
    assert.match(requests[0], /api\.groq\.com/);
    assert.match(requests[1], /generativelanguage\.googleapis\.com/);
  } finally {
    axios.defaults.adapter = original;
  }
});

test('reports provider readiness independently', async () => {
  const original = axios.defaults.adapter;
  axios.defaults.adapter = async config => response(config, { data: [] });
  try {
    const status = await getAIStatus();
    assert.equal(status.ready, true);
    assert.equal(status.activeProvider, 'groq');
    assert.equal(status.groq.ready, true);
    assert.equal(status.gemini.ready, true);
  } finally {
    axios.defaults.adapter = original;
  }
});
