/**
 * ViewOnce Command - Reveal view-once messages
 */

const { downloadMediaMessage, downloadContentFromMessage } = require('@whiskeysockets/baileys');
const config = require('../../config');
const { normalizeJidWithLid, buildComparableIds } = require('../../utils/jidHelper');
const messageStore = require('../../utils/messageStore');

const MEDIA_TYPES = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage'];
const SILENT_LOGGER = {
  info() {},
  debug() {},
  warn() {},
  error() {},
  trace() {},
  child() { return SILENT_LOGGER; }
};

function inspectMessage(message) {
  let content = message || {};
  let fromViewOnceContainer = false;

  for (let depth = 0; depth < 8 && content && typeof content === 'object'; depth += 1) {
    if (content.viewOnceMessage || content.viewOnceMessageV2 || content.viewOnceMessageV2Extension) {
      fromViewOnceContainer = true;
    }

    const inner = content.ephemeralMessage?.message
      || content.viewOnceMessage?.message
      || content.viewOnceMessageV2?.message
      || content.viewOnceMessageV2Extension?.message
      || content.documentWithCaptionMessage?.message
      || content.deviceSentMessage?.message
      || content.associatedChildMessage?.message
      || content.message?.message;
    if (!inner) break;
    content = inner;
  }

  return { content, fromViewOnceContainer };
}

function unwrapMessage(message) {
  return inspectMessage(message).content;
}

function getViewOnceMedia(quotedMessage) {
  const { content: quoted, fromViewOnceContainer } = inspectMessage(quotedMessage);

  for (const type of MEDIA_TYPES) {
    const media = quoted[type];
    if (!media || typeof media !== 'object') continue;

    const explicitViewOnce = media.viewOnce === true || media.viewOnce === 1;
    const explicitlyDisabled = media.viewOnce === false || media.viewOnce === 0;

    if (explicitViewOnce || (fromViewOnceContainer && !explicitlyDisabled)) {
      return { messageType: type, message: { [type]: media } };
    }
  }

  return null;
}

function extractContextInfo(message) {
  const currentMessage = unwrapMessage(message);
  if (!currentMessage || typeof currentMessage !== 'object') return null;

  const preferredFields = [
    'extendedTextMessage',
    'imageMessage',
    'videoMessage',
    'audioMessage',
    'documentMessage',
    'stickerMessage',
    'buttonsResponseMessage',
    'listResponseMessage',
    'templateButtonReplyMessage'
  ];

  for (const field of preferredFields) {
    if (currentMessage[field]?.contextInfo?.stanzaId) {
      return currentMessage[field].contextInfo;
    }
  }

  for (const value of Object.values(currentMessage)) {
    if (value && typeof value === 'object' && value.contextInfo?.stanzaId) {
      return value.contextInfo;
    }
  }

  return null;
}

function isBotParticipant(participant, sock) {
  if (!participant || !sock?.user) return false;
  const botRefs = [sock.user.id, sock.user.lid].filter(Boolean);
  const participantVariants = buildComparableIds(participant);
  return botRefs.some((ref) =>
    buildComparableIds(ref).some((botVariant) => participantVariants.includes(botVariant))
  );
}

function hasUsableMessage(entry) {
  return Boolean(entry?.message && typeof entry.message === 'object' && Object.keys(entry.message).length > 0);
}

async function getQuotedTargetMessage(chatId, contextInfo) {
  if (!contextInfo?.stanzaId) return null;

  const cachedMessage = await messageStore.loadMessage(chatId, contextInfo.stanzaId);
  if (hasUsableMessage(cachedMessage)) return cachedMessage;

  if (contextInfo.remoteJid && contextInfo.remoteJid !== chatId) {
    const crossChatCached = await messageStore.loadMessage(contextInfo.remoteJid, contextInfo.stanzaId);
    if (hasUsableMessage(crossChatCached)) return crossChatCached;
  }

  if (!contextInfo.quotedMessage || Object.keys(contextInfo.quotedMessage).length === 0) {
    return null;
  }

  return {
    key: {
      remoteJid: contextInfo.remoteJid || chatId,
      id: contextInfo.stanzaId,
      participant: contextInfo.participant
    },
    message: contextInfo.quotedMessage
  };
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function downloadViewOnceMedia(sock, targetMessage, downloader = downloadMediaMessage) {
  const logger = sock?.logger && typeof sock.logger.info === 'function' ? sock.logger : SILENT_LOGGER;

  if (downloader !== downloadMediaMessage) {
    return downloader(
      targetMessage,
      'buffer',
      {},
      { logger, reuploadRequest: sock?.updateMediaMessage }
    );
  }

  const mediaInfo = getViewOnceMedia(targetMessage?.message);
  const unwrapped = unwrapMessage(targetMessage?.message);
  const detectedType = mediaInfo?.messageType
    || MEDIA_TYPES.find((type) => unwrapped?.[type]);
  const media = detectedType ? (mediaInfo?.message?.[detectedType] || unwrapped?.[detectedType]) : null;
  const normalizedTarget = detectedType && media
    ? { key: targetMessage?.key, message: { [detectedType]: media } }
    : targetMessage;

  // Baileys' downloadMediaMessage rejects messages that have directPath+mediaKey
  // without a full `url` field; downloadContentFromMessage supports directPath directly.
  if (media && !media.url && media.directPath && media.mediaKey) {
    const mediaType = detectedType.replace('Message', '');
    try {
      const stream = await downloadContentFromMessage(media, mediaType);
      return await streamToBuffer(stream);
    } catch (directErr) {
      const status = directErr?.status || directErr?.output?.statusCode;
      if ((status === 404 || status === 410) && typeof sock?.updateMediaMessage === 'function') {
        await sock.updateMediaMessage(normalizedTarget);
        const retryStream = await downloadContentFromMessage(media, mediaType);
        return await streamToBuffer(retryStream);
      }
      throw directErr;
    }
  }

  try {
    return await downloader(
      normalizedTarget,
      'buffer',
      {},
      { logger, reuploadRequest: sock?.updateMediaMessage }
    );
  } catch (error) {
    if (media?.directPath && media?.mediaKey) {
      const mediaType = detectedType.replace('Message', '');
      const stream = await downloadContentFromMessage(media, mediaType);
      return await streamToBuffer(stream);
    }
    throw error;
  }
}

module.exports = {
  name: 'viewonce',
  aliases: ['readvo', 'vv', 'readviewonce', 'wow', 'view'],
  category: 'general',
  description: 'Reveal view-once messages and forward them to owner DM',
  usage: '.viewonce (or .view once) (reply to view-once message)',
  getViewOnceMedia,
  getQuotedTargetMessage,
  downloadViewOnceMedia,

  async execute(sock, msg) {
    try {
      const chatId = msg.key.remoteJid;
      const ctx = extractContextInfo(msg.message);

      if (!ctx?.stanzaId) {
        return await sock.sendMessage(
          chatId,
          { text: '🗑️ Reply to a *view-once* message to reveal it.' },
          { quoted: msg }
        );
      }

      const targetMessage = await getQuotedTargetMessage(chatId, ctx);
      if (!targetMessage?.message) {
        return await sock.sendMessage(
          chatId,
          { text: '❌ I could not retrieve that replied-to message. Try again while it is still in recent chat history.' },
          { quoted: msg }
        );
      }

      const mediaInfo = getViewOnceMedia(targetMessage.message);
      if (!mediaInfo) {
        return await sock.sendMessage(
          chatId,
          { text: '❌ This is not a view-once message!' },
          { quoted: msg }
        );
      }

      const { messageType: mtype, message: actualMsg } = mediaInfo;
      const mediaMessage = actualMsg[mtype];
      const downloadTarget = {
        key: {
          remoteJid: targetMessage.key?.remoteJid || ctx.remoteJid || chatId,
          id: targetMessage.key?.id || ctx.stanzaId,
          participant: targetMessage.key?.participant || ctx.participant,
          fromMe: typeof targetMessage.key?.fromMe === 'boolean'
            ? targetMessage.key.fromMe
            : isBotParticipant(ctx.participant, sock)
        },
        message: actualMsg
      };

      if (!mediaMessage.url && !mediaMessage.directPath) {
        if (!mediaMessage.mediaKey) {
          throw new Error('WhatsApp stripped the media key from that quoted view-once message and it was not in the bot cache. Ask the sender to resend it.');
        }
        if (typeof sock.updateMediaMessage !== 'function') {
          throw new Error('WhatsApp did not include a media download URL or media key for the quoted message. Ask the sender to resend it.');
        }
        await sock.updateMediaMessage(downloadTarget);
      }

      const buffer = await downloadViewOnceMedia(sock, downloadTarget);
      if (!buffer || !buffer.length) {
        throw new Error('Downloaded view-once media was empty.');
      }

      const caption = mediaMessage.caption || '';
      const configuredOwner = Array.isArray(config.ownerNumber)
        ? config.ownerNumber[0]
        : config.ownerNumber;
      const ownerSource = configuredOwner || sock?.user?.id || '';
      const ownerJid = ownerSource
        ? normalizeJidWithLid(ownerSource.includes('@') ? ownerSource : `${ownerSource}@s.whatsapp.net`)
        : null;

      if (!ownerJid) {
        return await sock.sendMessage(
          chatId,
          { text: '❌ No owner number configured to forward view-once content.' },
          { quoted: msg }
        );
      }

      // Send to owner's DM only - no messages in the source chat
      const sourceText = `📩 Revealed view-once from ${chatId}`;
      await sock.sendMessage(ownerJid, { text: sourceText });

      if (/video/.test(mtype)) {
        await sock.sendMessage(ownerJid, {
          video: buffer,
          caption,
          gifPlayback: mediaMessage.gifPlayback === true,
          mimetype: mediaMessage.mimetype || 'video/mp4'
        });
      } else if (/image/.test(mtype)) {
        await sock.sendMessage(ownerJid, {
          image: buffer,
          caption,
          mimetype: mediaMessage.mimetype || 'image/jpeg'
        });
      } else if (/audio/.test(mtype)) {
        await sock.sendMessage(ownerJid, {
          audio: buffer,
          ptt: mediaMessage.ptt === true,
          mimetype: mediaMessage.mimetype || 'audio/ogg; codecs=opus'
        });
      } else if (mtype === 'documentMessage') {
        await sock.sendMessage(ownerJid, {
          document: buffer,
          fileName: actualMsg.documentMessage?.fileName || 'document',
          caption,
          mimetype: actualMsg.documentMessage?.mimetype || 'application/octet-stream'
        });
      } else if (mtype === 'stickerMessage') {
        await sock.sendMessage(ownerJid, {
          sticker: buffer
        });
      }

      // Delete the trigger command message after successful delivery to owner
      try {
        await sock.sendMessage(chatId, { delete: msg.key });
      } catch (delErr) {
        console.error('[viewonce] failed to delete trigger:', delErr.message);
      }
    } catch (error) {
      console.error('Error in viewonce command:', error);
      await sock.sendMessage(
        msg.key.remoteJid,
        {
          text:
            '❌ Error processing view-once message: ' +
            (error.message || 'Unknown error')
        },
        { quoted: msg }
      );
    }
  }
};
