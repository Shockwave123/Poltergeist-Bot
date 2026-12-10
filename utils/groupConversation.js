/**
 * Small persistent rolling group message history for summaries.
 * Cached in memory with debounced atomic writes so messages never block on disk I/O.
 */

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '../database/groupConversation.json');
const MAX_MESSAGES = 500;
const FLUSH_DELAY_MS = 2000;

let cache = null;
let flushTimer = null;

function read() {
  if (cache) return cache;
  try {
    if (fs.existsSync(FILE)) {
      const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
      cache = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      return cache;
    }
  } catch {
    /* start fresh if unreadable */
  }
  cache = {};
  return cache;
}

function flush() {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!cache) return true;
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const tmpPath = `${FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(cache), 'utf8');
    fs.renameSync(tmpPath, FILE);
    return true;
  } catch (err) {
    console.error('[groupConversation] save error:', err.message);
    return false;
  }
}

function scheduleWrite() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush();
  }, FLUSH_DELAY_MS);
  if (typeof flushTimer.unref === 'function') flushTimer.unref();
}

function addMessage(chatId, sender, text) {
  if (!chatId || !text) return;
  const data = read();
  const history = data[chatId] || [];
  history.push({ sender, text: String(text).trim(), at: Date.now() });
  data[chatId] = history.slice(-MAX_MESSAGES);
  scheduleWrite();
}

function getMessages(chatId, limit = 100) {
  return (read()[chatId] || []).slice(-limit);
}

function clearMessages(chatId) {
  const data = read();
  delete data[chatId];
  flush();
}

module.exports = { addMessage, getMessages, clearMessages, flush };
