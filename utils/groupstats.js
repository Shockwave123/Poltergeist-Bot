const fs = require('fs');
const path = require('path');
const moment = require('moment-timezone');
const config = require('../config');

const DB_PATH = path.join(__dirname, '../database/groupStats.json');
const FLUSH_DELAY_MS = 2000;
const RETENTION_DAYS = 14;

let dbCache = null;
let flushTimer = null;

function loadDB() {
  if (dbCache) return dbCache;
  try {
    if (fs.existsSync(DB_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'));
      dbCache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      return dbCache;
    }
  } catch {
    /* ignore corrupt cache and start fresh */
  }
  dbCache = {};
  return dbCache;
}

function flush() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!dbCache) return true;
  try {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    const tmpPath = `${DB_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(dbCache), 'utf8');
    fs.renameSync(tmpPath, DB_PATH);
    return true;
  } catch (err) {
    console.error('[groupStats] save error:', err.message);
    return false;
  }
}

function scheduleSave() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush();
  }, FLUSH_DELAY_MS);
  if (typeof flushTimer.unref === 'function') flushTimer.unref();
}

function pruneOldDays(groupMap, now) {
  const cutoff = now.clone().subtract(RETENTION_DAYS, 'days').format('YYYY-MM-DD');
  for (const dateKey of Object.keys(groupMap)) {
    if (dateKey < cutoff) delete groupMap[dateKey];
  }
}

function addMessage(groupId, senderId, opts = {}) {
  const db = loadDB();
  const localNow = moment().tz(config.timezone);
  const today = localNow.format('YYYY-MM-DD');
  const hour = Number(localNow.format('H'));

  if (!db[groupId]) db[groupId] = {};
  if (!db[groupId][today]) {
    pruneOldDays(db[groupId], localNow);
    db[groupId][today] = {
      total: 0,
      users: {},
      hours: {},
      night: {},
      mentioned: {},
      stickers: {},
    };
  }

  const g = db[groupId][today];
  if (!g.users) g.users = {};
  if (!g.hours) g.hours = {};
  if (!g.night) g.night = {};
  if (!g.mentioned) g.mentioned = {};
  if (!g.stickers) g.stickers = {};
  if (typeof g.total !== 'number') g.total = 0;

  g.total++;
  g.users[senderId] = (g.users[senderId] || 0) + 1;
  g.hours[hour] = (g.hours[hour] || 0) + 1;

  if (hour >= 22 || hour < 6) {
    g.night[senderId] = (g.night[senderId] || 0) + 1;
  }

  if (opts.mentions?.length) {
    for (const m of opts.mentions) {
      g.mentioned[m] = (g.mentioned[m] || 0) + 1;
    }
  }

  if (opts.sticker) {
    g.stickers[senderId] = (g.stickers[senderId] || 0) + 1;
  }

  scheduleSave();
}

function getStats(groupId) {
  const db = loadDB();
  const today = moment().tz(config.timezone).format('YYYY-MM-DD');
  if (!db[groupId] || !db[groupId][today]) return null;
  return db[groupId][today];
}

function getWeeklyStats(groupId) {
  const db = loadDB();
  if (!db[groupId]) return null;

  const users = {};
  let total = 0;
  const now = moment().tz(config.timezone);

  for (let i = 0; i < 7; i++) {
    const key = now.clone().subtract(i, 'days').format('YYYY-MM-DD');
    const day = db[groupId][key];
    if (!day) continue;
    total += day.total || 0;
    for (const [uid, count] of Object.entries(day.users || {})) {
      users[uid] = (users[uid] || 0) + count;
    }
  }

  if (!total) return null;
  return { total, users };
}

function rankUsers(map, limit = 5) {
  return Object.entries(map || {})
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit);
}

module.exports = { addMessage, getStats, getWeeklyStats, rankUsers, flush };
