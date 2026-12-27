/**
 * Provider-neutral text generation with Groq as the primary provider
 * and Gemini as an optional fallback. Existing Gemini exports remain
 * available for backward compatibility.
 */
import axios from 'axios';

const GROQ_API_URL = 'https://api.groq.com/openai/v1';
const GEMINI_API_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const GROQ_API_KEY = process.env.GROQ_API_KEY;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';
const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';
const TIMEOUT = Math.max(1000, Number(process.env.AI_TIMEOUT_MS || process.env.GEMINI_TIMEOUT_MS || 60000));
const PREFERRED_PROVIDER = (process.env.AI_PROVIDER || 'groq').toLowerCase();

function errorMessage(error) {
  return error?.response?.data?.error?.message ||
    error?.response?.data?.message || error?.message || 'Unknown provider error';
}

function retryable(error) {
  const status = error?.response?.status;
  return status === 408 || status === 429 || status === 500 || status === 502 ||
    status === 503 || status === 504 || !status;
}

async function withRetry(operation, provider) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      console.warn('⚠️ ' + provider + ' request failed (' + attempt + '/2):', errorMessage(error));
      if (attempt < 2 && retryable(error)) {
        await new Promise(resolve => setTimeout(resolve, 700 * attempt));
        continue;
      }
      break;
    }
  }
  throw new Error(provider + ': ' + errorMessage(lastError));
}

async function queryGroq(prompt, options = {}) {
  if (!GROQ_API_KEY) throw new Error('GROQ_API_KEY is not configured');
  return withRetry(async () => {
    const response = await axios.post(GROQ_API_URL + '/chat/completions', {
      model: GROQ_MODEL,
      messages: [{ role: 'user', content: prompt }],
      temperature: options.temperature ?? 0.7,
      max_completion_tokens: options.maxOutputTokens || 2048,
    }, {
      headers: { Authorization: 'Bearer ' + GROQ_API_KEY, 'Content-Type': 'application/json' },
      timeout: TIMEOUT,
    });
    const text = response.data?.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error('Empty response from Groq');
    return text;
  }, 'Groq');
}

async function queryGeminiInternal(prompt, options = {}) {
  if (!GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not configured');
  return withRetry(async () => {
    const response = await axios.post(
      GEMINI_API_URL + '/' + GEMINI_MODEL + ':generateContent',
      {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: options.temperature ?? 0.7,
          maxOutputTokens: options.maxOutputTokens || 2048,
        },
      },
      {
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_API_KEY },
        timeout: TIMEOUT,
      }
    );
    const text = response.data?.candidates?.[0]?.content?.parts
      ?.map(part => part.text || '').join('').trim();
    if (!text) {
      const reason = response.data?.promptFeedback?.blockReason;
      throw new Error(reason ? 'Gemini blocked the prompt: ' + reason : 'Empty response from Gemini');
    }
    return text;
  }, 'Gemini');
}

function providerOrder() {
  const configured = {
    groq: Boolean(GROQ_API_KEY),
    gemini: Boolean(GEMINI_API_KEY),
  };
  const preferred = PREFERRED_PROVIDER === 'gemini' ? 'gemini' : 'groq';
  const other = preferred === 'groq' ? 'gemini' : 'groq';
  return [preferred, other].filter(provider => configured[provider]);
}

export async function queryAI(prompt, options = {}) {
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new Error('AI prompt must be a non-empty string');
  }
  const providers = providerOrder();
  if (!providers.length) {
    throw new Error('No AI provider configured. Set GROQ_API_KEY or GEMINI_API_KEY.');
  }

  const failures = [];
  for (const provider of providers) {
    try {
      const result = provider === 'groq'
        ? await queryGroq(prompt, options)
        : await queryGeminiInternal(prompt, options);
      if (provider !== providers[0]) {
        console.info('✅ AI fallback succeeded using ' + provider);
      }
      return result;
    } catch (error) {
      failures.push(error.message);
      console.error('❌ ' + provider + ' inference failed:', error.message);
    }
  }
  throw new Error('All configured AI providers failed: ' + failures.join(' | '));
}

async function checkGroq() {
  if (!GROQ_API_KEY) return { ready: false, configured: false, model: GROQ_MODEL };
  try {
    await axios.get(GROQ_API_URL + '/models', {
      headers: { Authorization: 'Bearer ' + GROQ_API_KEY },
      timeout: 10000,
    });
    return { ready: true, configured: true, model: GROQ_MODEL };
  } catch (error) {
    return { ready: false, configured: true, model: GROQ_MODEL, error: errorMessage(error) };
  }
}

async function checkGemini() {
  if (!GEMINI_API_KEY) return { ready: false, configured: false, model: GEMINI_MODEL };
  try {
    await axios.get(GEMINI_API_URL + '/' + GEMINI_MODEL, {
      headers: { 'x-goog-api-key': GEMINI_API_KEY },
      timeout: 10000,
    });
    return { ready: true, configured: true, model: GEMINI_MODEL };
  } catch (error) {
    return { ready: false, configured: true, model: GEMINI_MODEL, error: errorMessage(error) };
  }
}

export async function getAIStatus() {
  const [groq, gemini] = await Promise.all([checkGroq(), checkGemini()]);
  const order = PREFERRED_PROVIDER === 'gemini' ? ['gemini', 'groq'] : ['groq', 'gemini'];
  const active = order.find(provider => (provider === 'groq' ? groq : gemini).ready);
  return {
    ready: Boolean(active),
    activeProvider: active || null,
    model: active === 'groq' ? GROQ_MODEL : active === 'gemini' ? GEMINI_MODEL : null,
    groq,
    gemini,
  };
}

// Backward-compatible exports for older modules and scripts.
export const queryGemini = queryAI;
export const getGeminiStatus = getAIStatus;
export const queryOllama = queryAI;
export const getOllamaStatus = getAIStatus;
