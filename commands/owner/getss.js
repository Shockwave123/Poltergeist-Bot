/**
 * GetSS Command - Send any replied-to message/status to owner DM
 *
 * Reply to any message (status, text, image, video, document, audio, sticker)
 * with .getss and it will be forwarded directly to the bot owner's DM.
 */

const { downloadContentFromMessage } = require('@whiskeysockets/baileys');
const config = require('../../config');
const { normalizeJidWithLid } = require('../../utils/jidHelper');

module.exports = {
  name: 'getss',
  aliases: [
    'statusget', 'getstatus',
    // short saves - less typing when grabbing a status
    // (note: '.ss' is taken by ssweb.js and '.steal' by take.js, so they are not here)
    'save', 'savestatus', 'savess', 'keeps', 'keepstatus',
    'takess', 'snag', 'grab', 'grabstatus', 'mine',
    'sendss', 'sendtome', 'forwardss', 'fwdss', 'gotss',
  ],
  category: 'owner',
  description: 'Send any replied-to message/status to your owner DM',
  usage: '.getss (reply to any message/status)',
  ownerOnly: true,

  async execute(sock, msg, args) {
    try {
      const chatId = msg.key.remoteJid;

      // Gather contextInfo from any message type that carries a quoted (replied) message
      const message = msg.message || {};
      const ctx = message.extendedTextMessage?.contextInfo
        || message.imageMessage?.contextInfo
        || message.videoMessage?.contextInfo
        || message.buttonsResponseMessage?.contextInfo
        || message.listResponseMessage?.contextInfo
        || message.documentMessage?.contextInfo
        || message.audioMessage?.contextInfo
        || message.stickerMessage?.contextInfo;

      if (!ctx || !ctx.quotedMessage) {
        return await sock.sendMessage(chatId, {
          text: '❌ Please reply to a message/status with .getss to send it to your DM.'
        }, { quoted: msg });
      }

      const quotedMsg = ctx.quotedMessage;

      // Try to extract the actual media/text from various status/forwarded wrappers
      let actualMsg = null;
      let mtype = null;

      if (quotedMsg.groupStatusMessageV2?.message) {
        actualMsg = quotedMsg.groupStatusMessageV2.message;
        mtype = Object.keys(actualMsg)[0];
      } else if (quotedMsg.groupStatusMessage?.message) {
        actualMsg = quotedMsg.groupStatusMessage.message;
        mtype = Object.keys(actualMsg)[0];
      } else {
        // Fallback: the quoted message itself may contain the media
        const keys = Object.keys(quotedMsg || {});
        // Prefer common media keys
        const candidates = ['imageMessage','videoMessage','documentMessage','audioMessage','stickerMessage','conversation','extendedTextMessage','contactMessage'];
        for (const k of candidates) {
          if (keys.includes(k)) {
            mtype = k;
            actualMsg = quotedMsg;
            break;
          }
        }
        // If still null, pick the first non-protocol key
        if (!actualMsg && keys.length) {
          mtype = keys.find(k => !k.endsWith('Message') || k !== 'protocolMessage') || keys[0];
          actualMsg = quotedMsg;
        }
      }

      if (!actualMsg || !mtype) {
        return await sock.sendMessage(chatId, { text: '❌ Could not extract media/text from the replied message.' }, { quoted: msg });
      }

      const ownerNumber = Array.isArray(config.ownerNumber) ? config.ownerNumber[0] : config.ownerNumber;
      const ownerJid = ownerNumber ? normalizeJidWithLid(
        ownerNumber.includes('@') ? ownerNumber : `${ownerNumber}@s.whatsapp.net`
      ) : null;

      if (!ownerJid) {
        return await sock.sendMessage(chatId, { text: '❌ No owner configured.' }, { quoted: msg });
      }

      // ---- Text status / message ----
      if (mtype === 'conversation' || mtype === 'extendedTextMessage' || mtype === 'text') {
        const text = actualMsg.conversation || actualMsg.extendedTextMessage?.text || '';
        await sock.sendMessage(ownerJid, {
          text: `📩 Status/Message forwarded from ${chatId}\n\n${text}`
        });
        return await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } });
      }

      // Determine download type
      const downloadType = mtype === 'imageMessage' ? 'image' : mtype === 'videoMessage' ? 'video' : mtype === 'audioMessage' ? 'audio' : 'document';

      // If the media is wrapped (e.g., groupStatusMessageV2.message.imageMessage), adjust pointer.
      // downloadContentFromMessage expects raw media content: { mediaKey, directPath?, url? }.
      let mediaObject = actualMsg[mtype] || actualMsg;
      if (actualMsg[mtype] && typeof actualMsg[mtype] === 'object') {
        const inner = actualMsg[mtype];
        // Unwrap single-key media wrappers like { imageMessage: {...} } or { message: {...}, mimetype: ... }
        const mediaKeys = ['imageMessage','videoMessage','documentMessage','audioMessage','stickerMessage'];
        if (mediaKeys.some(k => inner[k] && typeof inner[k] === 'object')) {
          mediaObject = inner;
        } else if (inner.message && typeof inner.message === 'object' && mediaKeys.some(k => inner.message[k])) {
          mediaObject = inner.message;
        } else {
          mediaObject = inner;
        }
      }

      // Validate mediaObject has downloadable media fields
      if (!mediaObject || typeof mediaObject !== 'object' || (!mediaObject.mediaKey && !mediaObject.url && !mediaObject.directPath)) {
        return await sock.sendMessage(chatId, {
          text: '❌ The replied status has no downloadable media. Try replying to a media status instead.'
        }, { quoted: msg });
      }

      // Download media
      const stream = await downloadContentFromMessage(mediaObject, downloadType);
      let buffer = Buffer.from([]);
      for await (const chunk of stream) {
        buffer = Buffer.concat([buffer, chunk]);
      }

      const caption = mediaObject?.caption || '';

      // Send to owner
      if (/video/.test(mtype)) {
        await sock.sendMessage(ownerJid, { video: buffer, caption });
      } else if (/image/.test(mtype)) {
        await sock.sendMessage(ownerJid, { image: buffer, caption });
      } else if (/audio/.test(mtype)) {
        await sock.sendMessage(ownerJid, { audio: buffer, ptt: true });
      } else if (mtype === 'documentMessage' || mtype === 'document') {
        await sock.sendMessage(ownerJid, { document: buffer, fileName: mediaObject?.fileName || 'file', caption });
      } else if (mtype === 'stickerMessage') {
        await sock.sendMessage(ownerJid, { sticker: buffer });
      } else {
        // Generic fallback: send as document
        await sock.sendMessage(ownerJid, { document: buffer, fileName: 'file' });
      }

      await sock.sendMessage(chatId, { react: { text: '✅', key: msg.key } });
    } catch (error) {
      console.error('Error in getss command:', error);
      try {
        await sock.sendMessage(msg.key.remoteJid, { text: '❌ Error sending status: ' + (error.message || 'Unknown') }, { quoted: msg });
      } catch (e) {}
    }
  }
};
