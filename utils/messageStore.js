/**
 * Small in-memory message cache used by Baileys for message retries, poll votes,
 * and view-once recovery. View-once payloads are also persisted to a tiny
 * bounded ring buffer on disk so restarts or memory cleanups never lose them.
 */

const fs = require('fs');
const path = require('path');
const { BufferJSON } = require('@whiskeysockets/baileys');
const { buildComparableIds } = require('./jidHelper');

// Render free tier (512MB): keep the cache modest. 60 chats x 40 msgs is plenty
// for view-once recovery and message retries while using far less RAM.
const MAX_CHATS = 60;
const MAX_MESSAGES_PER_CHAT = 40;
const MAX_VIEW_ONCE_MESSAGES = 60;
const VIEWONCE_CACHE_FILE = process.env.VIEWONCE_CACHE_FILE
  || path.join(__dirname, '..', 'database', 'viewonce_cache.json');
const VIEWONCE_FLUSH_DELAY_MS = 300;

const store = {
  messages: new Map(),
  viewOnceMessages: new Map(),
  maxChats: MAX_CHATS,
  maxPerChat: MAX_MESSAGES_PER_CHAT,
  maxViewOnce: MAX_VIEW_ONCE_MESSAGES,
};

let viewOnceFlushTimer = null;

function isSystemJid(jid) {
  if (!jid || typeof jid !== 'string') return false;
  return jid.includes('@broadcast')
    || jid.includes('status.broadcast')
    || jid.includes('@newsletter')
    || jid.includes('@newsletter.');
}

function hasUsableMessage(entry) {
  return Boolean(entry?.message && typeof entry.message === 'object' && Object.keys(entry.message).length > 0);
}

function hasViewOnceContent(messageContent) {
  let current = messageContent;
  for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth += 1) {
    if (current.viewOnceMessage || current.viewOnceMessageV2 || current.viewOnceMessageV2Extension) {
      return true;
    }
    for (const key of ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage']) {
      if (current[key] && (current[key].viewOnce === true || current[key].viewOnce === 1)) {
        return true;
      }
    }
    current = current.ephemeralMessage?.message
      || current.deviceSentMessage?.message
      || current.documentWithCaptionMessage?.message
      || current.associatedChildMessage?.message
      || current.editedMessage?.message
      || current.message?.message
      || null;
  }
  return false;
}

function loadViewOnceCacheFromDisk() {
  try {
    if (!fs.existsSync(VIEWONCE_CACHE_FILE)) return;
    const raw = fs.readFileSync(VIEWONCE_CACHE_FILE, 'utf8').trim();
    if (!raw) return;
    const entries = JSON.parse(raw, BufferJSON.reviver);
    if (!Array.isArray(entries)) return;
    for (const entry of entries.slice(-store.maxViewOnce)) {
      const id = entry?.key?.id;
      if (id && hasUsableMessage(entry)) {
        store.viewOnceMessages.set(id, entry);
      }
    }
  } catch (error) {
    console.warn('[messageStore] could not load view-once cache:', error.message);
  }
}

function flushViewOnceCache() {
  if (viewOnceFlushTimer) {
    clearTimeout(viewOnceFlushTimer);
    viewOnceFlushTimer = null;
  }
  try {
    const entries = Array.from(store.viewOnceMessages.values()).slice(-store.maxViewOnce);
    fs.mkdirSync(path.dirname(VIEWONCE_CACHE_FILE), { recursive: true });
    const tmpPath = `${VIEWONCE_CACHE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(entries, BufferJSON.replacer), 'utf8');
    fs.renameSync(tmpPath, VIEWONCE_CACHE_FILE);
    return true;
  } catch (error) {
    console.warn('[messageStore] could not persist view-once cache:', error.message);
    return false;
  }
}

function scheduleViewOnceFlush() {
  if (viewOnceFlushTimer) return;
  viewOnceFlushTimer = setTimeout(() => {
    viewOnceFlushTimer = null;
    flushViewOnceCache();
  }, VIEWONCE_FLUSH_DELAY_MS);
  if (typeof viewOnceFlushTimer.unref === 'function') viewOnceFlushTimer.unref();
}

loadViewOnceCacheFromDisk();

function storeForChat(jid, id, message) {
  if (!jid || !id) return;
  let chatMessages = store.messages.get(jid);
  if (!chatMessages) chatMessages = new Map();

  // Never let an empty/ciphertext stub overwrite a real message payload
  const existing = chatMessages.get(id);
  if (hasUsableMessage(existing) && !hasUsableMessage(message)) {
    return;
  }

  chatMessages.set(id, message);

  while (chatMessages.size > store.maxPerChat) {
    chatMessages.delete(chatMessages.keys().next().value);
  }

  store.messages.delete(jid);
  store.messages.set(jid, chatMessages);
  while (store.messages.size > store.maxChats) {
    store.messages.delete(store.messages.keys().next().value);
  }
}

function add(message) {
  const { remoteJid, remoteJidAlt, id } = message?.key || {};
  if (!remoteJid || !id || isSystemJid(remoteJid)) return;

  storeForChat(remoteJid, id, message);
  if (remoteJidAlt && remoteJidAlt !== remoteJid && !isSystemJid(remoteJidAlt)) {
    storeForChat(remoteJidAlt, id, message);
  }

  if (hasViewOnceContent(message.message) && hasUsableMessage(message)) {
    store.viewOnceMessages.delete(id);
    store.viewOnceMessages.set(id, message);
    while (store.viewOnceMessages.size > store.maxViewOnce) {
      store.viewOnceMessages.delete(store.viewOnceMessages.keys().next().value);
    }
    scheduleViewOnceFlush();
  }
}

function bind(ev) {
  ev.on('messages.upsert', ({ messages }) => {
    if (Array.isArray(messages)) {
      messages.forEach(add);
    }
  });

  // Retry receipts & late message decryptions arrive via messages.update
  ev.on('messages.update', (updates) => {
    if (!Array.isArray(updates)) return;
    for (const item of updates) {
      if (item?.key?.id && item?.update?.message) {
        add({
          key: item.key,
          message: item.update.message,
          messageTimestamp: item.update.messageTimestamp
        });
      }
    }
  });
}

async function loadMessage(remoteJid, id) {
  if (!id) return null;

  let stubFallback = null;
  const pick = (candidate) => {
    if (!candidate) return null;
    if (hasUsableMessage(candidate)) return candidate;
    if (!stubFallback) stubFallback = candidate;
    return null;
  };

  if (remoteJid) {
    const direct = pick(store.messages.get(remoteJid)?.get(id));
    if (direct) return direct;

    for (const variant of buildComparableIds(remoteJid)) {
      const matched = pick(store.messages.get(variant)?.get(id));
      if (matched) return matched;
    }
  }

  const cachedViewOnce = pick(store.viewOnceMessages.get(id));
  if (cachedViewOnce) return cachedViewOnce;

  for (const chatMessages of store.messages.values()) {
    const found = pick(chatMessages.get(id));
    if (found) return found;
  }

  return stubFallback;
}

store.add = add;
store.bind = bind;
store.loadMessage = loadMessage;
store.flushViewOnceCache = flushViewOnceCache;
module.exports = store;
