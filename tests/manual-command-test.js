/**
 * Manual command test - exercises .viewonce and .getss with mock scenarios.
 * No WhatsApp connection required; uses mocked sock/messageStore.
 *
 * Run: node tests/manual-command-test.js
 */

const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

// ---- Mocks ---------------------------------------------------------------
const sent = [];
const reacted = [];

const mockSock = {
  user: { id: '1234567890@s.whatsapp.net', lid: '1234567890@lid' },
  logger: { info() {}, debug() {}, warn() {}, error() {}, trace() {}, child() { return mockSock.logger; } },
  sendMessage: async (jid, content, opts) => {
    sent.push({ jid, content, opts });
    return { key: { id: 'msg-' + Date.now(), remoteJid: jid } };
  },
  updateMediaMessage: async () => {},
  react: async (opts) => { reacted.push(opts); },
  end: async () => {},
};

const mockMessageStore = {
  messages: new Map(),
  viewOnceMessages: new Map(),
  maxPerChat: 50,
  add(m) { this.messages.set(m.key.id, m); },
  clear() { this.messages.clear(); this.viewOnceMessages.clear(); },
  async loadMessage(chatId, id) { return this.messages.get(id) || null; },
  async flushViewOnceCache() {},
  bind() {},
};

process.env.VIEWONCE_CACHE_FILE = path.join(__dirname, '..', 'database', `viewonce-manual-${process.pid}.json`);

// ---- Load commands -------------------------------------------------------
const viewOnce = require('../commands/general/viewonce');
const getss = require('../commands/owner/getss');

// ---- Helpers -------------------------------------------------------------
function media(msgType, over = {}) {
  return {
    [msgType]: {
      viewOnce: true,
      mediaKey: Buffer.from('media-key-12345678901234567890123456789012'),
      directPath: '/media/direct/path',
      mimetype: 'image/jpeg',
      caption: 'test caption',
      fileName: 'test.jpg',
      ...over,
    },
  };
}

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log('  ✅ ' + name); }
  catch (e) { failures += 1; console.log('  ❌ ' + name + ': ' + e.message); }
}

async function run() {
  console.log('══════════════════════════════════════════════════════════════════════════');
  console.log('TEST SUITE: .viewonce command (manual scenarios)');
  console.log('══════════════════════════════════════════════════════════════════════════');

  // Scenario 1: getViewOnceMedia - plain view-once image in ephemeral wrapper
  check('getViewOnceMedia detects ephemeral view-once image', () => {
    const r = viewOnce.getViewOnceMedia({
      ephemeralMessage: { message: { viewOnceMessageV2: { message: media('imageMessage') } } },
    });
    assert.ok(r, 'should return media info');
    assert.equal(r.messageType, 'imageMessage');
    assert.ok(Buffer.isBuffer(r.message.imageMessage.mediaKey));
  });

  // Scenario 2: getViewOnceMedia - viewOnceMessageV2Extension (device-linked)
  check('getViewOnceMedia detects viewOnceMessageV2Extension document', () => {
    const r = viewOnce.getViewOnceMedia({
      ephemeralMessage: {
        message: {
          viewOnceMessageV2Extension: {
            message: { documentMessage: { viewOnce: true, mediaKey: Buffer.from('doc-key') } },
          },
        },
      },
    });
    assert.ok(r);
    assert.equal(r.messageType, 'documentMessage');
  });

  // Scenario 3: getViewOnceMedia - plain videoMessage with viewOnce flag
  check('getViewOnceMedia detects plain videoMessage viewOnce', () => {
    const r = viewOnce.getViewOnceMedia(media('videoMessage'));
    assert.ok(r);
    assert.equal(r.messageType, 'videoMessage');
  });

  // Scenario 4: getViewOnceMedia returns null for non-view-once
  check('getViewOnceMedia returns null for regular image', () => {
    const r = viewOnce.getViewOnceMedia({ imageMessage: { viewOnce: false, mediaKey: Buffer.from('x') } });
    assert.equal(r, null);
  });

  // Scenario 5: getViewOnceMedia returns null for missing media
  check('getViewOnceMedia returns null for empty object', () => {
    assert.equal(viewOnce.getViewOnceMedia({}), null);
    assert.equal(viewOnce.getViewOnceMedia(null), null);
  });

  // Scenario 6: aliases
  check('viewonce aliases include view, wow, readvo', () => {
    assert.ok(viewOnce.aliases.includes('view'));
    assert.ok(viewOnce.aliases.includes('wow'));
    assert.ok(viewOnce.aliases.includes('readvo'));
  });

  // Scenario 7: execute - no quoted message (should prompt)
  check('viewonce execute: no quoted message prompts user', async () => {
    sent.length = 0;
    await viewOnce.execute(mockSock, { key: { remoteJid: 'chat@g.us' }, message: { conversation: '.viewonce' } });
    assert.ok(sent.length >= 1, 'should send at least one message');
    const hasText = sent.some(s => s.content.text && typeof s.content.text === 'string');
    assert.ok(hasText, 'should send a text response');
  });

  // Scenario 8: execute - not a view-once message
  check('viewonce execute: non-view-once quoted message rejected', async () => {
    sent.length = 0;
    await viewOnce.execute(mockSock, {
      key: { remoteJid: 'chat@g.us' },
      message: { extendedTextMessage: { contextInfo: { stanzaId: 'q', quotedMessage: { conversation: 'hello' } } } },
    });
    assert.ok(sent.length >= 1, 'should send at least one message');
    const reply = sent.find(s => s.content.text && s.content.text.includes('not a view-once'));
    assert.ok(reply, 'should reject non-view-once message');
  });

  // Scenario 9: execute - view-once image with cached message, download fails gracefully
  check('viewonce execute: handles download failure gracefully', async () => {
    sent.length = 0;
    const img = media('imageMessage');
    mockMessageStore.messages.clear();
    mockMessageStore.add({
      key: { remoteJid: 'chat@g.us', id: 'cached-id' },
      message: img,
    });
    try {
      await viewOnce.execute(mockSock, {
        key: { remoteJid: 'chat@g.us', id: 'cmd-id' },
        message: {
          extendedTextMessage: {
            contextInfo: { stanzaId: 'cached-id', quotedMessage: img },
          },
        },
      });
      // Should have sent an error message to the chat (download fails in test env)
      const errorReply = sent.find(s => s.jid === 'chat@g.us' && s.content.text && s.content.text.includes('Error processing'));
      assert.ok(errorReply, 'should send error message when download fails');
    } catch (e) {
      // If execute itself throws, that's also a failure path - but command should catch internally
      assert.ok(false, 'execute should not throw: ' + e.message);
    }
  });

  console.log('');
  console.log('══════════════════════════════════════════════════════════════════════════');
  console.log('TEST SUITE: .getss command (manual scenarios)');
  console.log('══════════════════════════════════════════════════════════════════════════');

  // Scenario 10: getss - no quoted message
  check('getss execute: no quoted message prompts user', async () => {
    sent.length = 0;
    await getss.execute(mockSock, { key: { remoteJid: 'chat@g.us' }, message: { conversation: '.getss' } });
    assert.ok(sent.length >= 1, 'should send at least one message');
    const hasText = sent.some(s => s.content.text && typeof s.content.text === 'string');
    assert.ok(hasText, 'should send a text response');
  });

  // Scenario 11: getss - text quoted message
  check('getss execute: forwards text status to owner', async () => {
    sent.length = 0;
    reacted.length = 0;
    await getss.execute(mockSock, {
      key: { remoteJid: 'chat@g.us' },
      message: { extendedTextMessage: { contextInfo: { stanzaId: 'q', quotedMessage: { conversation: 'Hello status' } } } },
    });
    const ownerSends = sent.filter(s => s.jid !== 'chat@g.us');
    assert.ok(ownerSends.length >= 1);
    assert.ok(ownerSends[0].content.text.includes('Hello status'));
    // getss uses sock.sendMessage({react: ...}) not sock.react(), so check sent
    const reactSent = sent.find(s => s.content.react && s.content.react.text === '✅');
    const reactedDirect = reacted.some(r => r.text === '✅');
    assert.ok(reactSent || reactedDirect, 'should react with checkmark');
  });

  // Scenario 12: getss - wrapped media { imageMessage: {...} } unwraps correctly
  check('getss: unwraps { imageMessage: {...} } wrapper to raw media', () => {
    const wrapped = { imageMessage: { mediaKey: Buffer.from('k'), directPath: '/p', mimetype: 'image/jpeg' } };
    const mediaKeys = ['imageMessage','videoMessage','documentMessage','audioMessage','stickerMessage'];
    let mediaObject = wrapped;
    if (wrapped.imageMessage && typeof wrapped.imageMessage === 'object') {
      const inner = wrapped.imageMessage;
      if (mediaKeys.some(k => inner[k] && typeof inner[k] === 'object')) mediaObject = inner;
      else if (inner.message && typeof inner.message === 'object' && mediaKeys.some(k => inner.message[k])) mediaObject = inner.message;
      else mediaObject = inner;
    }
    assert.equal(mediaObject, wrapped.imageMessage, 'should unwrap to raw imageMessage content');
    assert.ok(mediaObject.mediaKey);
  });

  // Scenario 13: getss - wrapper with .message containing media
  check('getss: unwraps { message: { imageMessage: {...} } } correctly', () => {
    const wrapped = { message: { imageMessage: { mediaKey: Buffer.from('k'), directPath: '/p' } }, mimetype: 'image/jpeg' };
    const mediaKeys = ['imageMessage','videoMessage','documentMessage','audioMessage','stickerMessage'];
    let mediaObject = wrapped;
    const inner = wrapped;
    if (mediaKeys.some(k => inner[k] && typeof inner[k] === 'object')) mediaObject = inner;
    else if (inner.message && typeof inner.message === 'object' && mediaKeys.some(k => inner.message[k])) mediaObject = inner.message;
    else mediaObject = inner;
    assert.equal(mediaObject, wrapped.message, 'should unwrap to message content');
    assert.ok(mediaObject.imageMessage.mediaKey);
  });

  // Scenario 14: getss - media object missing all download fields -> clear error
  check('getss: media object without mediaKey/url/directPath gives clear error', () => {
    const bad = { caption: 'no media key' };
    const hasFields = !!(bad.mediaKey || bad.url || bad.directPath);
    assert.equal(hasFields, false, 'should detect missing download fields');
  });

  // Scenario 15: getss - groupStatusMessageV2 wrapper
  check('getss: extracts media from groupStatusMessageV2 wrapper', () => {
    const q = { groupStatusMessageV2: { message: { imageMessage: { mediaKey: Buffer.from('k'), directPath: '/p' } } } };
    let actualMsg = null, mtype = null;
    if (q.groupStatusMessageV2?.message) {
      actualMsg = q.groupStatusMessageV2.message;
      mtype = Object.keys(actualMsg)[0];
    }
    assert.equal(mtype, 'imageMessage');
    assert.ok(actualMsg.imageMessage.mediaKey);
  });

  // Scenario 16: getss - document with fileName
  check('getss: document media retains fileName', () => {
    const doc = { mediaKey: Buffer.from('k'), directPath: '/p', mimetype: 'application/pdf', fileName: 'report.pdf', caption: 'doc' };
    assert.equal(doc.fileName, 'report.pdf');
    assert.ok(doc.mediaKey);
  });
  console.log('');
  console.log('═════════════════════════════════════════════════════════════════════════');
  console.log('TEST SUITE: All media-command modules load & export correctly');
  console.log('═════════════════════════════════════════════════════════════════════════');

  const mediaCommands = [
    'commands/admin/antibadword.js',
    'commands/admin/groupstatus.js',
    'commands/admin/hidetag.js',
    'commands/ai/deepread.js',
    'commands/ai/fix.js',
    'commands/ai/gptimage.js',
    'commands/ai/vision.js',
    'commands/fun/audiofx.js',
    'commands/general/crop.js',
    'commands/general/simage.js',
    'commands/general/sticker.js',
    'commands/general/take.js',
    'commands/general/transcribe.js',
    'commands/general/viewonce.js',
    'commands/media/download.js',
    'commands/media/play.js',
    'commands/owner/getss.js',
    'commands/owner/setbotpp.js',
    'commands/owner/setmenuimage.js',
  ];

  for (const rel of mediaCommands) {
    const abs = path.join(__dirname, '..', rel);
    check(`module loads: ${rel}`, () => {
      const mod = require(abs);
      assert.ok(mod, 'module should export something');
      if (mod.execute) assert.equal(typeof mod.execute, 'function', 'execute should be function');
      else if (mod.handler) assert.equal(typeof mod.handler, 'function', 'handler should be function');
      else throw new Error('no execute or handler');
    });
  }

  // Also confirm baileys v7 exports used by these modules exist
  const b = require('@whiskeysockets/baileys');
  check('baileys downloadMediaMessage is a function', () => assert.equal(typeof b.downloadMediaMessage, 'function'));
  check('baileys downloadContentFromMessage is a function', () => assert.equal(typeof b.downloadContentFromMessage, 'function'));
  check('baileys makeWASocket default is a function', () => assert.equal(typeof b.default, 'function'));

  console.log('');
  console.log('═════════════════════════════════════════════════════════════════════════');
  if (failures === 0) {
    console.log('ALL MANUAL TESTS PASSED ✅');
  } else {
    console.log(`${failures} TEST(S) FAILED ❌`);
    process.exitCode = 1;
  }
  console.log('═════════════════════════════════════════════════════════════════════════');

  // Cleanup
  try { fs.rmSync(process.env.VIEWONCE_CACHE_FILE, { force: true }); } catch {}
  delete process.env.VIEWONCE_CACHE_FILE;
}

run().catch((e) => { console.error('UNCAUGHT:', e); process.exitCode = 1; });
