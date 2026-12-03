/**
 * AI provider usage tracker - rolling-window counters for rate-limit monitoring.
 *
 * Providers without a balance/quota API (Google Gemini, NVIDIA NIM) can only be
 * monitored by counting this bot's own requests. Providers WITH a balance API
 * (OpenRouter, Z.AI) are also tracked locally so `.credit` can show throughput
 * between balance refreshes.
 *
 * Windows per provider:
 *   - RPM: requests in the trailing 60 s
 *   - TPM: input tokens in the trailing 60 s
 *   - RPD: requests since midnight Pacific time (Google's daily reset; a sane
 *          daily window for the others too)
 *
 * Limits default to free-tier values; override with env vars:
 *   GEMINI_RPM_LIMIT / GEMINI_TPM_LIMIT / GEMINI_RPD_LIMIT
 *   NVIDIA_RPM_LIMIT / NVIDIA_TPM_LIMIT / NVIDIA_RPD_LIMIT
 *   OPENROUTER_RPM_LIMIT / OPENROUTER_TPM_LIMIT / OPENROUTER_RPD_LIMIT
 *   ZAI_RPM_LIMIT / ZAI_TPM_LIMIT / ZAI_RPD_LIMIT
 */

const PACIFIC_TZ = 'America/Los_Angeles';

// Free-tier defaults; AI Studio / build.nvidia.com show exact per-project values.
const DEFAULT_LIMITS = {
  gemini: { rpm: 10, tpm: 250000, rpd: 250 },
  // NVIDIA NIM free tier is commonly ~40 RPM per model (unofficial)
  nvidia: { rpm: 40, tpm: 40000, rpd: 500 },
  openrouter: { rpm: 20, tpm: 1000000, rpd: 1000 },
  zai: { rpm: 20, tpm: 1000000, rpd: 1000 },
};

const envLimit = (provider, metric) => {
  const v = Number(process.env[`${provider.toUpperCase()}_${metric.toUpperCase()}_LIMIT`]);
  return Number.isFinite(v) && v > 0 ? v : null;
};

const MAX_EVENTS = 5000;

// provider -> { rpmEvents: [], tpmEvents: [], rpdCount, rpdDayKey }
const providers = new Map();

function providerState(provider) {
  let state = providers.get(provider);
  if (!state) {
    state = { rpmEvents: [], tpmEvents: [], rpdCount: 0, rpdDayKey: currentPacificDayKey() };
    providers.set(provider, state);
  }
  return state;
}

function currentPacificDayKey() {
  // YYYY-MM-DD in America/Los_Angeles - daily limits reset at midnight Pacific.
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: PACIFIC_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function trimOld(events, cutoff) {
  while (events.length && events[0].at < cutoff) events.shift();
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
}

/** Record one generateContent call for a provider. tokens = estimated input token count. */
function record(provider, tokens = 0) {
  const key = String(provider || 'gemini').toLowerCase();
  const now = Date.now();
  const state = providerState(key);

  const dayKey = currentPacificDayKey();
  if (dayKey !== state.rpdDayKey) {
    state.rpdDayKey = dayKey;
    state.rpdCount = 0;
  }
  state.rpdCount += 1;

  state.rpmEvents.push({ at: now });
  state.tpmEvents.push({ at: now, tokens: Math.max(0, Number(tokens) || 0) });
  trimOld(state.rpmEvents, now - 60 * 1000);
  trimOld(state.tpmEvents, now - 60 * 1000);
}

/** Rough token estimate (~4 chars/token, floor 1) when no real count exists. */
function estimateTokens(text) {
  const s = typeof text === 'string' ? text : JSON.stringify(text || '');
  if (!s) return 1;
  return Math.max(1, Math.ceil(s.length / 4));
}

/**
 * Snapshot for the .credit command.
 * @returns {{ rpm: {used, limit}, tpm: {used, limit}, rpd: {used, limit, resetsAtMs} }}
 */
function snapshot(provider) {
  const key = String(provider || 'gemini').toLowerCase();
  const now = Date.now();
  const state = providerState(key);
  trimOld(state.rpmEvents, now - 60 * 1000);
  trimOld(state.tpmEvents, now - 60 * 1000);

  const dayKey = currentPacificDayKey();
  if (dayKey !== state.rpdDayKey) {
    state.rpdDayKey = dayKey;
    state.rpdCount = 0;
  }

  const defaults = DEFAULT_LIMITS[key] || DEFAULT_LIMITS.gemini;

  // Next midnight Pacific: find the UTC instant where the Pacific clock rolls
  // over to a new day. Walk forward from "now" in 15-minute steps, checking the
  // Pacific date of each candidate instant - cheap, correct across DST.
  let resetsAtMs = null;
  try {
    const pacificDate = (ms) => new Intl.DateTimeFormat('en-CA', {
      timeZone: PACIFIC_TZ, year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date(ms));
    let candidate = Math.ceil(now / (15 * 60 * 1000)) * 15 * 60 * 1000;
    for (let i = 0; i < 24 * 4; i += 1) {
      if (pacificDate(candidate) !== dayKey) { resetsAtMs = candidate; break; }
      candidate += 15 * 60 * 1000;
    }
  } catch {
    resetsAtMs = null;
  }

  return {
    rpm: { used: state.rpmEvents.length, limit: envLimit(key, 'rpm') ?? defaults.rpm },
    tpm: {
      used: state.tpmEvents.reduce((sum, e) => sum + e.tokens, 0),
      limit: envLimit(key, 'tpm') ?? defaults.tpm,
    },
    rpd: {
      used: state.rpdCount,
      limit: envLimit(key, 'rpd') ?? defaults.rpd,
      resetsAtMs,
    },
  };
}

module.exports = { record, estimateTokens, snapshot };
