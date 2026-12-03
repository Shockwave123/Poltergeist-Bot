/**
 * Small in-memory message cache used by Baileys for message retries, poll votes,
 * and view-once recovery.
 */

const { buildComparableIds } = require('./jidHelper');

// Render free tier (512MB): keep the cache modest. 60 chats x 40 msgs is plenty
// for view-once recovery and message retries while using far less RAM.
const MAX_CHATS = 60;
const MAX_MESSAGES_PER_CHAT = 40;
const MAX_VIEW_ONCE_MESSAGES = 60;

const store = {
  messages: new Map(),
  viewOnceMessages: new Map(),
  maxChats: MAX_CHATS,
  maxPerChat: MAX_MESSAGES_PER_CHAT,
  maxViewOnce: MAX_VIEW_ONCE_MESSAGES,
};

function isSystemJid(jid) {
  if (!jid || typeof jid !== 'string') return false;
  return jid.includes('@broadcast')
    || jid.includes('status.broadcast')
    || jid.includes('@newsletter')
    || jid.includes('@newsletter.');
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
      || current.message?.message
      || null;
  }
  return false;
}

function storeForChat(jid, id, message) {
  if (!jid || !id) return;
  let chatMessages = store.messages.get(jid);
  if (!chatMessages) chatMessages = new Map();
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

  if (hasViewOnceContent(message.message)) {
    store.viewOnceMessages.delete(id);
    store.viewOnceMessages.set(id, message);
    while (store.viewOnceMessages.size > store.maxViewOnce) {
      store.viewOnceMessages.delete(store.viewOnceMessages.keys().next().value);
    }
  }
}

function bind(ev) {
  ev.on('messages.upsert', ({ messages }) => {
    if (Array.isArray(messages)) {
      messages.forEach(add);
    }
  });
}

async function loadMessage(remoteJid, id) {
  if (!id) return null;

  if (remoteJid) {
    const direct = store.messages.get(remoteJid)?.get(id);
    if (direct) return direct;

    for (const variant of buildComparableIds(remoteJid)) {
      const matched = store.messages.get(variant)?.get(id);
      if (matched) return matched;
    }
  }

  const cachedViewOnce = store.viewOnceMessages.get(id);
  if (cachedViewOnce) return cachedViewOnce;

  for (const chatMessages of store.messages.values()) {
    const found = chatMessages.get(id);
    if (found) return found;
  }

  return null;
}

store.add = add;
store.bind = bind;
store.loadMessage = loadMessage;
module.exports = store;
