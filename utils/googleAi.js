/**
 * Unified AI Engine - Supports Google Gemini, OpenRouter, NVIDIA NIM and Z.AI
 * Seamless text and multimodal generation with dynamic model fallback.
 */

const axios = require('axios');
const config = require('../config');
const aiUsage = require('./aiUsage');

// Reuse a single axios instance with connection pooling for all AI requests
// This reduces DNS/TCP/TLS overhead on repeated requests
const aiAxios = axios.create({
  maxRedirects: 2,
  httpAgent: new (require('http').Agent)({ keepAlive: true, maxSockets: 50, maxFreeSockets: 10 }),
  httpsAgent: new (require('https').Agent)({ keepAlive: true, maxSockets: 50, maxFreeSockets: 10 }),
});

// ==========================================
// Google Gemini Configuration & Fallbacks
// ==========================================
// Order: fastest/cheapest first → slowest last
// Flash-lite variants prioritized for lower latency and cost
const GEMINI_STATIC_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.8-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.6-flash-lite',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
];

const EXCLUDED_MODEL_PATTERN = /(image|tts|embedding|aqa|robotics|computer[-_]?use|native[-_]?audio|live[-_]?api)/i;
const MODEL_CACHE_TTL = 6 * 60 * 60 * 1000; // 6 hours
const discoveredGeminiModelsCache = new Map(); // apiKey -> { models: string[], fetchedAt: number }
const workingGeminiModelCache = new Map(); // apiKey -> model name that last succeeded

// ==========================================
// OpenRouter Configuration & Fallbacks
// ==========================================
// Order: fastest/cheapest first → slowest/expensive last
// Flash-class models prioritized for latency; free models kept for cost
const OPENROUTER_TEXT_MODELS = [
  'openrouter/auto',                          // auto-select best available
  'google/gemini-2.0-flash-001',             // fastest Gemini via OpenRouter
  'google/gemini-2.0-flash-lite-preview',    // even faster, cheaper
  'deepseek/deepseek-chat',                  // fast, low-cost
  'meta-llama/llama-3.3-70b-instruct:free',  // free tier
  'mistralai/mistral-small-24b-instruct:free', // free tier
];

const OPENROUTER_VISION_MODELS = [
  'google/gemini-2.0-flash-001',             // fastest vision
  'google/gemini-2.0-flash-lite-preview',    // faster, cheaper vision
  'meta-llama/llama-3.2-11b-vision-instruct:free', // free vision
  'qwen/qwen-2.5-vl-72b-instruct:free',      // free vision
  'openai/gpt-4o-mini',                      // paid, fallback only
];

const workingOpenRouterModelCache = new Map(); // apiKey -> model name that last succeeded
const SUPPORTED_PROVIDERS = ['gemini', 'openrouter', 'nvidia', 'zai'];

// Periodically clear model caches to prevent unbounded RAM growth
setInterval(() => {
  discoveredGeminiModelsCache.clear();
  workingGeminiModelCache.clear();
  workingOpenRouterModelCache.clear();
}, MODEL_CACHE_TTL).unref();

/**
 * Resolve the ordered list of AI credentials to try.
 *
 * Order: explicit key -> the user's personal key -> global provider keys.
 * Both GEMINI_API_KEY/GEMINI_API_KEYS/GOOGLE_AI_API_KEY and OPENROUTER_API_KEY/OPENROUTER_API_KEYS
 * accept several keys separated by commas, spaces or new lines, so the bot keeps answering
 * when one key runs out of quota or a provider is temporarily offline.
 * Set AI_PROVIDER_PRIORITY to a comma-separated provider order.
 */
function resolveAiCredentialChain(options = {}) {
  const chain = [];
  const seen = new Set();
  const allowedProviders = Array.isArray(options.providers)
    ? new Set(options.providers.filter((provider) => SUPPORTED_PROVIDERS.includes(provider)))
    : null;

  const push = (key, provider, source) => {
    const clean = String(key || '').trim().replace(/^["']|["']$/g, '');
    if (clean.length < 15 || seen.has(clean)) return;
    const resolvedProvider = provider || detectProviderFromKey(clean);
    if (allowedProviders && !allowedProviders.has(resolvedProvider)) return;
    seen.add(clean);
    chain.push({
      key: clean,
      provider: resolvedProvider,
      source,
      label: providerLabel(resolvedProvider),
      healthId: keyId(resolvedProvider, clean),
    });
  };

  let userConf = null;
  if (options.senderId) {
    try {
      userConf = require('./userApiKeys').getUserAiConfig(options.senderId);
    } catch (e) {
      // Ignore if userApiKeys is unavailable
    }
  }

  // 1. Explicit key passed by the caller
  if (options.apiKey && typeof options.apiKey === 'string') {
    const savedProvider = userConf?.key === options.apiKey ? userConf.provider : null;
    push(options.apiKey, options.provider || savedProvider, 'options');
  }

  // 2. Per-user key saved with `.aikey set`
  if (userConf?.key) push(userConf.key, userConf.provider, 'personal');

  // 3. Global environment keys, respecting the configured provider priority
  for (const provider of providerPriority()) {
    for (const key of collectProviderKeys(provider)) push(key, provider, 'global');
  }

  return chain;
}

/**
 * Resolve a single AI credential (first entry of the failover chain).
 * Kept for backwards compatibility with commands that only need one key.
 */
function resolveAiCredentials(options = {}) {
  const [first] = resolveAiCredentialChain(options);
  return first ? { key: first.key, provider: first.provider, source: first.source } : null;
}

// ==========================================
// Provider helpers, multi-key parsing & health tracking
// ==========================================

const AI_KEY_COOLDOWN_MS = {
  invalid: 10 * 60 * 1000, // dead key - park it for 10 minutes
  rateLimit: 60 * 1000, // quota/rate limit - retry after a minute
  network: 45 * 1000, // provider offline/unreachable
  server: 30 * 1000, // 5xx from the provider
  other: 15 * 1000,
};

const aiKeyHealth = new Map(); // healthId -> { downUntil, lastError, lastOkAt, failCount }

/** Stable, non-reversible id used to track a key's health without logging it. */
function keyId(provider, key) {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) % 1000000007;
  const prefix = { gemini: 'gm', openrouter: 'or', nvidia: 'nv', zai: 'za' }[provider] || 'ai';
  return `${prefix}:${key.slice(0, 4)}…${String(hash).slice(-4)}`;
}

function providerLabel(provider) {
  return {
    gemini: 'Google Gemini',
    openrouter: 'OpenRouter',
    nvidia: 'NVIDIA NIM',
    zai: 'Z.AI'
  }[provider] || 'Google Gemini';
}

function detectProviderFromKey(key) {
  const clean = String(key || '').trim();
  if (/^nvapi-/i.test(clean)) return 'nvidia';
  if (/^zai-/i.test(clean)) return 'zai';
  return clean.startsWith('sk-or-') || clean.startsWith('sk-') ? 'openrouter' : 'gemini';
}

/** Provider try-order (AI_PROVIDER_PRIORITY can reorder any configured providers).
 *  Default order: prioritize fastest/cheapest providers first for lower latency.
 */
function providerPriority() {
  const configured = String(process.env.AI_PROVIDER_PRIORITY || '')
    .toLowerCase()
    .split(/[\s,;]+/)
    .filter((provider) => SUPPORTED_PROVIDERS.includes(provider));
  const defaultPriority = ['gemini', 'openrouter', 'nvidia', 'zai']; // gemini flash is typically fastest
  return [...new Set([...configured, ...defaultPriority])];
}

/** Read every key configured for a provider (several keys per variable are supported). */
function collectProviderKeys(provider) {
  const sources = {
    gemini: [
      process.env.GEMINI_API_KEYS,
      process.env.GEMINI_API_KEY,
      process.env.GOOGLE_AI_API_KEY,
      config?.apiKeys?.gemini || config?.apiKeys?.googleAi
    ],
    openrouter: [
      process.env.OPENROUTER_API_KEYS,
      process.env.OPENROUTER_API_KEY,
      config?.apiKeys?.openrouter
    ],
    nvidia: [
      process.env.NVIDIA_NIM_API_KEYS,
      process.env.NVIDIA_NIM_API_KEY,
      process.env.NVIDIA_API_KEY,
      config?.apiKeys?.nvidia
    ],
    zai: [
      process.env.ZAI_API_KEYS,
      process.env.ZAI_API_KEY,
      process.env.ZHIPUAI_API_KEY,
      config?.apiKeys?.zai
    ]
  };
  const raw = sources[provider] || [];
  return [...new Set(
    raw.filter(Boolean).join(',')
      .split(/[\s,;]+/)
      .map((key) => key.trim().replace(/^["']|["']$/g, ''))
      .filter((key) => key.length >= 15)
  )];
}

function isKeyCoolingDown(id) {
  const health = aiKeyHealth.get(id);
  return Boolean(health && health.downUntil > Date.now());
}

function markKeyOk(id) {
  aiKeyHealth.set(id, { downUntil: 0, lastError: '', lastOkAt: Date.now(), failCount: 0 });
}

function markKeyDown(id, kind, message) {
  const previous = aiKeyHealth.get(id) || { failCount: 0, lastOkAt: 0 };
  const cooldownMs = AI_KEY_COOLDOWN_MS[kind] || AI_KEY_COOLDOWN_MS.other;
  aiKeyHealth.set(id, {
    downUntil: Date.now() + cooldownMs,
    cooldownMs,
    lastError: message || '',
    lastOkAt: previous.lastOkAt || 0,
    failCount: (previous.failCount || 0) + 1,
  });
}

/** Work out why a provider call failed so the right cooldown can be applied. */
function classifyAiError(error) {
  const status = error?.response?.status;
  const code = String(error?.code || '');
  const message = String(error?.response?.data?.error?.message || error?.message || '').toLowerCase();

  if (status === 401 || status === 403 || message.includes('invalid api key') || message.includes('api_key_invalid')) {
    return 'invalid';
  }
  if (status === 429 || message.includes('rate limit') || message.includes('quota') || message.includes('resource_exhausted') || message.includes('insufficient')) {
    return 'rateLimit';
  }
    if (!error?.response || code === 'ECONNABORTED' || code === 'ENOTFOUND' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EAI_AGAIN' || message.includes('offline')) {
    return 'network';
  }
  if (status >= 500) return 'server';
  // "overloaded" / "service unavailable" style messages from either provider
  if (message.includes('overloaded') || message.includes('temporarily unavailable') || message.includes('service unavailable')) {
    return 'server';
  }
  return 'other';
}

function getRequestTimeout(options, fallback) {
  const configuredTimeout = Number(options.timeout) > 0 ? Number(options.timeout) : Math.min(fallback, 30000);
  if (!Number.isFinite(options.deadline)) return configuredTimeout;

  const remaining = options.deadline - Date.now();
  if (remaining <= 0) throw new Error('AI request time budget exceeded.');
  return Math.min(configuredTimeout, remaining);
}

/**
 * Snapshot of provider health for diagnostics (`.health`, `.aikey` status).
 */
function getAiHealth() {
  const chain = resolveAiCredentialChain({});
  const entries = chain.map((entry) => {
    const health = aiKeyHealth.get(entry.healthId) || {};
    const cooling = health.downUntil > Date.now();
    return {
      provider: entry.provider,
      label: entry.label,
      source: entry.source,
      keyId: entry.healthId,
      status: cooling ? 'cooling-down' : (health.failCount ? 'recovering' : 'ready'),
      cooldownSeconds: cooling ? Math.ceil((health.downUntil - Date.now()) / 1000) : 0,
      lastError: health.lastError || '',
      lastOkAt: health.lastOkAt || 0,
      failCount: health.failCount || 0,
    };
  });

  return {
    configured: chain.length > 0,
    totalKeys: chain.length,
    geminiKeys: chain.filter((entry) => entry.provider === 'gemini').length,
    openrouterKeys: chain.filter((entry) => entry.provider === 'openrouter').length,
    nvidiaKeys: chain.filter((entry) => entry.provider === 'nvidia').length,
    zaiKeys: chain.filter((entry) => entry.provider === 'zai').length,
    priority: providerPriority(),
    entries,
  };
}


function isConfigured(userKey = null) {
  if (userKey) return true;
  return Boolean(
    process.env.GEMINI_API_KEY ||
    process.env.GEMINI_API_KEYS ||
    process.env.GOOGLE_AI_API_KEY ||
    process.env.OPENROUTER_API_KEY ||
    process.env.OPENROUTER_API_KEYS ||
    process.env.NVIDIA_NIM_API_KEY ||
    process.env.NVIDIA_NIM_API_KEYS ||
    process.env.NVIDIA_API_KEY ||
    process.env.ZAI_API_KEY ||
    process.env.ZAI_API_KEYS ||
    process.env.ZHIPUAI_API_KEY ||
    config?.apiKeys?.gemini ||
    config?.apiKeys?.openrouter ||
    config?.apiKeys?.nvidia ||
    config?.apiKeys?.zai
  );
}

function getSetupMessage() {
  return [
    '🤖 *AI features are not configured yet!*',
    '',
    'You can easily set up your API key in a private chat:',
    '',
    '🔹 *Option 1: Google Gemini (Recommended - Free)*',
    '1. Get a free key at: https://aistudio.google.com/app/apikey',
    '2. Send in private chat: `.aikey set YOUR_GEMINI_KEY`',
    '',
    '🔹 *Option 2: OpenRouter (Multi-Model)*',
    '1. Get an API key at: https://openrouter.ai/keys',
    '2. Send in private chat: `.aikey set YOUR_OPENROUTER_KEY`',
    '',
    '🔹 *Option 3: NVIDIA NIM*',
    'Get an API key at https://build.nvidia.com/ and set `NVIDIA_NIM_API_KEY` in your deployment environment.',
    '',
    '🔹 *Option 4: Z.AI*',
    'Get an API key at https://z.ai/ and set `ZAI_API_KEY` in your deployment environment.',
    '',
    '💡 *For Bot Owners:* Configure multiple providers in your deployment environment and the bot will fail over automatically.'
  ].join('\n');
}

// Lower score = preferred. Stable flash models first; newer versions win ties.
function rankGeminiModel(name) {
  const n = name.toLowerCase();
  let score;
  if (n.includes('flash') && !n.includes('lite')) score = 0;
  else if (n.includes('flash')) score = 1;
  else if (n.includes('lite')) score = 2;
  else if (n.includes('pro')) score = 3;
  else score = 4;
  if (/preview|experimental|exp/.test(n)) score += 10;
  const version = parseFloat((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1]);
  if (!Number.isNaN(version)) score -= version / 100;
  return score;
}

// Asks Google which models this API key can actually call generateContent on.
async function discoverGeminiModels(apiKey, options = {}) {
  const cached = discoveredGeminiModelsCache.get(apiKey);
  if (cached && Date.now() - cached.fetchedAt < MODEL_CACHE_TTL) return cached.models;

  const response = await aiAxios.get('https://generativelanguage.googleapis.com/v1beta/models', {
    params: { pageSize: 100 },
    headers: { 'x-goog-api-key': apiKey },
    timeout: getRequestTimeout(options, 30000),
  });

  const models = (response.data?.models || [])
    .filter((model) => Array.isArray(model.supportedGenerationMethods)
      && model.supportedGenerationMethods.includes('generateContent'))
    .map((model) => String(model.name || '').replace(/^models\//, ''))
    .filter((name) => name && !EXCLUDED_MODEL_PATTERN.test(name))
    .sort((a, b) => rankGeminiModel(a) - rankGeminiModel(b));

  discoveredGeminiModelsCache.set(apiKey, { models, fetchedAt: Date.now() });
  return models;
}

/**
 * Execute generation via Google Gemini API
 */
async function generateGeminiContent(parts, apiKey, options = {}) {
  const payload = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      temperature: options.temperature ?? 0.5,
      topP: options.topP ?? 0.9,
      maxOutputTokens: options.maxOutputTokens ?? 750,
    },
  };

  const configuredModels = [process.env.GEMINI_MODEL, ...GEMINI_STATIC_MODELS]
    .filter((model, idx, arr) => model && arr.indexOf(model) === idx);

  const candidates = [workingGeminiModelCache.get(apiKey), ...configuredModels]
    .filter((model, idx, arr) => model && arr.indexOf(model) === idx);
  const modelCandidates = options.fast ? candidates.slice(0, 2) : candidates;

  const tried = [];
  let response = null;
  let lastError = null;

  const attemptModel = async (model) => {
    tried.push(model);
    const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const maxAttempts = options.fast ? 1 : 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await aiAxios.post(apiUrl, payload, {
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
          },
          timeout: getRequestTimeout(options, 30000), // reduced from 90s
        });
      } catch (error) {
        lastError = error;
        const status = error.response?.status;
        if (status === 404) return null; // Model not available for key
        if (status === 400 && error.response?.data?.error?.message?.includes('API_KEY_INVALID')) {
          throw new Error('Invalid Google Gemini API key. Please check your key at https://aistudio.google.com.');
        }
        if (status === 429 && attempt === 2) return null; // Quota exhausted, try fallback
        const retryable = !error.response || status === 408 || status === 429 || status >= 500;
        if (attempt === maxAttempts || !retryable) throw error;
        await new Promise((resolve) => setTimeout(resolve, 300 * attempt)); // reduced from 500ms
      }
    }
    return null;
  };

  for (const model of modelCandidates) {
    response = await attemptModel(model);
    if (response) break;
    if (workingGeminiModelCache.get(apiKey) === model) workingGeminiModelCache.delete(apiKey);
  }

  // If candidate models failed with 404, dynamically query available models
  if (!response && lastError?.response?.status === 404) {
    let discovered = [];
    try {
      discovered = await discoverGeminiModels(apiKey, options);
    } catch (e) {
      // Best-effort discovery
    }
    const discoveredCandidates = options.fast ? discovered.slice(0, 2) : discovered;
    for (const model of discoveredCandidates) {
      if (tried.includes(model)) continue;
      response = await attemptModel(model);
      if (response) break;
    }
  }

  if (!response) {
    if (lastError?.response?.status === 404) {
      throw new Error(`No Gemini model found for this key. Tried: ${tried.join(', ')}. Create a new key at https://aistudio.google.com.`);
    }
    if (lastError?.response?.status === 429) {
      throw new Error('Google Gemini rate limit/quota reached. Please wait a moment or try another model.');
    }
    throw lastError || new Error('Google Gemini request failed.');
  }

  const text = response.data?.candidates?.[0]?.content?.parts
    ?.map((part) => part.text || '')
    .join(' ')
    .trim();

  if (!text) throw new Error('Google Gemini returned an empty response.');

  // Track this request for rate-limit monitoring (.credit command)
  const tokensUsed = aiUsage.estimateTokens(parts);
  aiUsage.record('gemini', tokensUsed);

  const usedModel = tried[tried.length - 1];
  if (usedModel) workingGeminiModelCache.set(apiKey, usedModel);
  return text;
}

/**
 * Format Gemini-style parts into OpenAI / OpenRouter messages format.
 */
function formatOpenRouterMessages(parts) {
  const hasInlineMedia = parts.some((p) => p.inlineData);

  if (!hasInlineMedia) {
    const fullText = parts.map((p) => p.text || '').join('\n').trim();
    return [{ role: 'user', content: fullText }];
  }

  const contentArray = [];
  for (const part of parts) {
    if (part.text) {
      contentArray.push({ type: 'text', text: part.text });
    } else if (part.inlineData) {
      const mime = part.inlineData.mimeType || 'image/jpeg';
      const base64Data = part.inlineData.data;
      contentArray.push({
        type: 'image_url',
        image_url: {
          url: `data:${mime};base64,${base64Data}`,
        },
      });
    }
  }

  return [{ role: 'user', content: contentArray }];
}

/**
 * Execute generation via OpenRouter API
 */
async function generateOpenRouterContent(parts, apiKey, options = {}) {
  const hasMedia = parts.some((p) => p.inlineData);
  const messages = formatOpenRouterMessages(parts);

  const modelPool = hasMedia
    ? [process.env.OPENROUTER_VISION_MODEL, ...OPENROUTER_VISION_MODELS]
    : [process.env.OPENROUTER_MODEL, ...OPENROUTER_TEXT_MODELS];

  const uniqueModels = [workingOpenRouterModelCache.get(apiKey), ...modelPool]
    .filter((m, idx, arr) => m && arr.indexOf(m) === idx);
  const modelsToTry = options.fast ? uniqueModels.slice(0, 2) : uniqueModels;

  let lastError = null;
  const tried = [];

  for (const model of modelsToTry) {
    tried.push(model);
    try {
      const response = await aiAxios.post(
        'https://openrouter.ai/api/v1/chat/completions',
        {
          model,
          messages,
          temperature: options.temperature ?? 0.6,
          max_tokens: options.maxOutputTokens ?? 750,
        },
        {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'HTTP-Referer': 'https://github.com/Poltergeist-Bot',
            'X-Title': 'Poltergeist MD WhatsApp Bot',
            'Content-Type': 'application/json',
          },
          timeout: getRequestTimeout(options, 30000), // reduced from 90s
        }
      );

      const content = response.data?.choices?.[0]?.message?.content;
      if (content && typeof content === 'string' && content.trim()) {
        // Track OpenRouter request for rate-limit monitoring
        const tokensUsed = aiUsage.estimateTokens(parts);
        aiUsage.record('openrouter', tokensUsed);

        workingOpenRouterModelCache.set(apiKey, model);
        return content.trim();
      }
    } catch (err) {
      lastError = err;
      const status = err.response?.status;
      const errorMsg = err.response?.data?.error?.message || err.message;

      // Handle invalid key immediately
      if (status === 401 || errorMsg?.toLowerCase()?.includes('invalid api key')) {
        throw new Error('Invalid OpenRouter API key. Please check your key at https://openrouter.ai/keys.');
      }

      // Handle insufficient credits
      if (status === 402 || errorMsg?.toLowerCase()?.includes('credits') || errorMsg?.toLowerCase()?.includes('insufficient')) {
        throw new Error('OpenRouter account has insufficient credits. Check your balance at https://openrouter.ai/credits.');
      }

      // If 404 (model not found) or 429 (rate limit), continue to next fallback model
      if (status === 404 || status === 429 || status >= 500) {
        continue;
      }

      // Non-retryable client error
      if (status === 400) {
        throw new Error(`OpenRouter Error: ${errorMsg}`);
      }
    }
  }

  if (lastError?.response?.status === 429) {
    throw new Error('OpenRouter rate limit reached on available models. Please try again shortly.');
  }

  throw lastError || new Error(`Failed to generate response using OpenRouter models (${tried.join(', ')}).`);
}

async function generateCompatibleProviderContent(parts, apiKey, provider, options = {}) {
  const settings = provider === 'nvidia'
    ? {
      baseUrl: process.env.NVIDIA_NIM_BASE_URL || 'https://integrate.api.nvidia.com/v1',
      model: process.env.NVIDIA_NIM_MODEL || 'meta/llama-3.3-70b-instruct'
    }
    : {
      baseUrl: process.env.ZAI_BASE_URL || 'https://api.z.ai/api/paas/v4',
      model: process.env.ZAI_MODEL || 'glm-5.3'
    };
  const response = await aiAxios.post(
    `${settings.baseUrl.replace(/\/+$/, '')}/chat/completions`,
    {
      model: settings.model,
      messages: formatOpenRouterMessages(parts),
      temperature: options.temperature ?? 0.6,
      max_tokens: options.maxOutputTokens ?? 750,
      stream: false
    },
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      timeout: getRequestTimeout(options, 30000) // reduced from 90s
    }
  );
  const content = response.data?.choices?.[0]?.message?.content;
  const text = Array.isArray(content)
    ? content.map((part) => part.text || '').join('')
    : content;
  if (!text || typeof text !== 'string' || !text.trim()) {
    throw new Error(`${providerLabel(provider)} returned an empty response.`);
  }

  // Track NVIDIA/Z.AI requests for rate-limit monitoring
  const tokensUsed = aiUsage.estimateTokens(parts);
  aiUsage.record(provider, tokensUsed);

  return text.trim();
}

/**
 * Universal content generation function.
 * Seamlessly routes to Google Gemini or OpenRouter based on available key.
 *
 * @param {Array} parts - Array of content parts ({ text } and/or { inlineData })
 * @param {Object} options - { apiKey, provider, senderId, temperature, maxOutputTokens, timeout }
 * @returns {Promise<string>} Generated text
 */
async function generateContent(parts, options = {}) {
  const chain = resolveAiCredentialChain(options);

  if (!chain.length) {
    throw new Error(getSetupMessage());
  }

  // testAiKey()/explicit key checks must not silently succeed on a fallback key
  const candidates = options.noFailover ? chain.slice(0, 1) : chain;
  const requestOptions = Number(options.totalTimeout) > 0
    ? { ...options, deadline: Date.now() + Number(options.totalTimeout) }
    : options;

  const preferred = candidates.filter((entry) => !isKeyCoolingDown(entry.healthId));
  const ordered = preferred.length ? preferred : candidates; // all cooling down? try anyway

  const failures = [];

  for (const entry of ordered) {
    if (Number.isFinite(requestOptions.deadline) && Date.now() >= requestOptions.deadline) {
      failures.push('AI request time budget exceeded.');
      break;
    }

    try {
      const text = entry.provider === 'openrouter'
        ? await generateOpenRouterContent(parts, entry.key, requestOptions)
        : (entry.provider === 'nvidia' || entry.provider === 'zai')
          ? await generateCompatibleProviderContent(parts, entry.key, entry.provider, requestOptions)
          : await generateGeminiContent(parts, entry.key, requestOptions);

      markKeyOk(entry.healthId);

      // Let the caller know a fallback provider answered instead of the preferred one
      if (failures.length && typeof options.onProviderSwitch === 'function') {
        try {
          options.onProviderSwitch({ from: failures[0], to: entry });
        } catch (e) {
          // Callback errors must never break generation
        }
      }

      return text;
    } catch (error) {
      const kind = classifyAiError(error);
      markKeyDown(entry.healthId, kind, error.message);
      failures.push(`${entry.label} (${entry.source}) [${kind}]: ${error.message}`);

      // A single-key test must surface the exact provider error
      if (options.noFailover) throw error;
    }
  }

  throw new Error(
    '❌ All configured AI providers failed, so the request could not be answered.\n\n' +
    failures.map((line) => `• ${line}`).join('\n')
  );
}

/**
 * Quick ping test for an API key to verify validity before saving.
 *
 * @param {string} key - The API key
 * @param {string} provider - 'gemini' | 'openrouter'
 * @returns {Promise<{ ok: boolean, message: string }>}
 */
async function testAiKey(key, provider) {
  try {
    const testParts = [{ text: 'Respond with the word "OK" only.' }];
    const res = await generateContent(testParts, {
      apiKey: key,
      provider,
      noFailover: true, // only test the key the user just provided
      temperature: 0.1,
      maxOutputTokens: 10,
      timeout: 15000,
    });
    return { ok: true, message: res };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}

module.exports = {
  generateContent,
  getSetupMessage,
  isConfigured,
  resolveAiCredentials,
  resolveAiCredentialChain,
  testAiKey,
  getAiHealth,
  providerLabel,
  detectProviderFromKey,
  classifyAiError,
  // for .credit command - current usage vs. limits for all providers
  getProviderUsage: (provider) => aiUsage.snapshot(provider),
};
