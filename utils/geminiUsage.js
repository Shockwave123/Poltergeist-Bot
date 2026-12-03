/**
 * Gemini usage tracker - rolling-window counters for rate-limit monitoring.
 *
 * The Gemini API (generativelanguage.googleapis.com) exposes no endpoint to
 * query remaining quota - limits (RPM/TPM/RPD) are per project and only visible
 * in AI Studio, and 429 responses carry RetryInfo but no balance. So the only
 * way `.credit` can show "used vs. left" is to count this bot's own requests:
 *   - RPM: requests in the trailing 60 s
 *   - TPM: input tokens in the trailing 60 s
 *   - RPD: requests since midnight Pacific time (Google's daily reset)
 *
 * Limits default to Google AI Studio free tier; override with env vars
 * GEMINI_RPM_LIMIT / GEMINI_TPM_LIMIT / GEMINI_RPD_LIMIT if you are on a paid tier.
 */

const PACIFIC_TZ = 'America/Los_Angeles';

// Free-tier defaults (flash-class models); AI Studio shows exact per-project values.
const DEFAULT_RPM = Number(process.env.GEMINI_RPM_LIMIT) || 10;
const DEFAULT_TPM = Number(process.env.GEMINI_TPM_LIMIT) || 250000;
const DEFAULT_RPD = Number(process.env.GEMINI_RPD_LIMIT) || 250;

const MAX_EVENTS = 5000;

const rpmEvents = []; // { at: number } - one entry per request
const tpmEvents = []; // { at: number, tokens: number } - one entry per request
let rpdCount = 0;
let rpdDayKey = currentPacificDayKey();

function currentPacificDayKey() {
  // YYYY-MM-DD in America/Los_Angeles - RPD resets at midnight Pacific.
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

/** Record one generateContent call. tokens = estimated input token count. */
function record(tokens = 0) {
  const now = Date.now();

  const dayKey = currentPacificDayKey();
  if (dayKey !== rpdDayKey) {
    rpdDayKey = dayKey;
    rpdCount = 0;
  }
  rpdCount += 1;

  rpmEvents.push({ at: now });
  tpmEvents.push({ at: now, tokens: Math.max(0, Number(tokens) || 0) });
  trimOld(rpmEvents, now - 60 * 1000);
  trimOld(tpmEvents, now - 60 * 1000);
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
function snapshot() {
  const now = Date.now();
  trimOld(rpmEvents, now - 60 * 1000);
  trimOld(tpmEvents, now - 60 * 1000);

  const dayKey = currentPacificDayKey();
  if (dayKey !== rpdDayKey) {
    rpdDayKey = dayKey;
    rpdCount = 0;
  }

  // Next midnight Pacific: find the UTC instant where the Pacific clock rolls
  // over to a new day. Walk forward from "now" in 15-minute steps, checking the
  // Pacific date of each candidate instant - cheap, correct across DST.
  let resetsAtMs = null;
  try {
    const pacificDate = (ms) => new Intl.DateTimeFormat('en-CA', {
      timeZone: PACIFIC_TZ, year: 'numeric', month: '2-digit', day: '2-digit'
    }).format(new Date(ms));
    const todayKey = dayKey;
    let candidate = Math.ceil(now / (15 * 60 * 1000)) * 15 * 60 * 1000;
    for (let i = 0; i < 24 * 4; i += 1) {
      if (pacificDate(candidate) !== todayKey) { resetsAtMs = candidate; break; }
      candidate += 15 * 60 * 1000;
    }
  } catch {
    resetsAtMs = null;
  }

  return {
    rpm: { used: rpmEvents.length, limit: DEFAULT_RPM },
    tpm: { used: tpmEvents.reduce((sum, e) => sum + e.tokens, 0), limit: DEFAULT_TPM },
    rpd: { used: rpdCount, limit: DEFAULT_RPD, resetsAtMs },
  };
}

module.exports = { record, estimateTokens, snapshot };
