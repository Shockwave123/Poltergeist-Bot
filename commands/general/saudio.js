/**
 * SAudio Command - Convert a video (with sound) into a WhatsApp sound sticker.
 * Sound stickers = animated WebP + Ogg/Opus audio inside audioStickerMessage.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const webp = require('node-webpmux');
const config = require('../../config');
const { getTempDir, deleteTempFile } = require('../../utils/tempManager');
const {
  patchBaileysProto,
  buildSoundSticker,
  convertVideoToSoundStickerParts,
  downloadQuotedMedia,
} = require('../../utils/audioSticker');

const MAX_FILE_SIZE = 50 * 1024 * 1024;

function getQuotedMedia(msg) {
  const ctxInfo = msg.message?.extendedTextMessage?.contextInfo
    || msg.message?.imageMessage?.contextInfo
    || msg.message?.videoMessage?.contextInfo
    || msg.message?.documentMessage?.contextInfo
    || msg.message?.gifMessage?.contextInfo;
  if (!ctxInfo?.quotedMessage) return null;

  const quoted = ctxInfo.quotedMessage;
  const type = Object.keys(quoted).find((k) =>
    ['videoMessage', 'imageMessage', 'stickerMessage', 'documentMessage', 'gifMessage'].includes(k)
  );
  if (!type) return null;
  return {
    type,
    media: quoted[type],
    stanzaId: ctxInfo.stanzaId,
    participant: ctxInfo.participant,
  };
}

/** Embed pack EXIF into the animated WebP so it shows the pack name. */
async function addStickerExif(webpBuffer, emoji = '🎵') {
  const img = new webp.Image();
  await img.load(webpBuffer);

  const json = {
    'sticker-pack-id': crypto.randomBytes(32).toString('hex'),
    'sticker-pack-name': config.packname || 'Made by',
    emojis: [emoji],
  };

  const exifAttr = Buffer.from([
    0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x16, 0x00, 0x00, 0x00,
  ]);
  const jsonBuffer = Buffer.from(JSON.stringify(json), 'utf8');
  const exif = Buffer.concat([exifAttr, jsonBuffer]);
  exif.writeUIntLE(jsonBuffer.length, 14, 4);

  img.exif = exif;
  return img.save(null);
}

module.exports = {
  name: 'saudio',
  aliases: ['soundsticker', 'audiosticker', 'ssound', 'vs'],
  description: 'Convert a video with sound into a WhatsApp sound sticker (animated sticker with audio)',
  usage: '.saudio (reply to a video) - audio up to 10s is kept',
  category: 'general',

  async execute(sock, msg, args, extra) {
    const chatId = extra.from;

    try {
      // Locate the video: direct message or quoted
      let videoMessage = msg.message?.videoMessage || msg.message?.gifMessage;
      let targetMessage = msg;

      const quoted = getQuotedMedia(msg);
      if (!videoMessage && quoted && (quoted.type === 'videoMessage' || quoted.type === 'gifMessage' || quoted.type === 'documentMessage')) {
        videoMessage = quoted.media;
        targetMessage = {
          key: { remoteJid: chatId, id: quoted.stanzaId, participant: quoted.participant },
          message: quoted.quotedMessage || { [quoted.type]: quoted.media },
        };
      } else if (!videoMessage && quoted) {
        return extra.reply('🎵 Reply to a *video* with sound (GIFs work too) to make a sound sticker.');
      }

      if (!videoMessage) {
        return extra.reply(
          '🎵 *Sound Sticker*\n\n' +
          'Reply to a video with sound using *.saudio* to convert it into a sticker with audio.\n\n' +
          '• Audio is capped at 10 seconds\n' +
          '• Animated WebP + Ogg Opus are sent together\n\n' +
          '_(WhatsApp clients that support sound stickers will play the audio)_'
        );
      }

      // Download the video (with fallback for quoted messages)
      const mediaType = videoMessage === msg.message?.videoMessage
        ? 'videoMessage'
        : videoMessage === msg.message?.gifMessage
          ? 'gifMessage'
          : 'videoMessage';
      const videoBuffer = await downloadQuotedMedia(targetMessage, mediaType)
        .catch(async () => {
          // fall back to direct download from the current message with the determined media type
          return downloadQuotedMedia({ message: { [mediaType]: videoMessage } }, mediaType);
        });

      if (!videoBuffer || !videoBuffer.length) {
        return extra.reply('❌ Failed to download the video. Please try again.');
      }
      if (videoBuffer.length > MAX_FILE_SIZE) {
        return extra.reply(`❌ Video too large: ${(videoBuffer.length / 1024 / 1024).toFixed(2)}MB (max: 50MB).`);
      }

      await extra.reply('⏳ Converting to sound sticker...');

      // ffmpeg pipeline: animated WebP + Ogg/Opus
      const { webp, audio } = await convertVideoToSoundStickerParts(videoBuffer, {
        maxSeconds: 10,
      });

      // Embed pack EXIF in the visual
      const webpWithExif = await addStickerExif(webp, '🎵');

      // Build + send the audioStickerMessage
      const waMsg = await buildSoundSticker(sock, webpWithExif, audio, { jid: chatId });
      await sock.relayMessage(chatId, waMsg.message, { messageId: waMsg.key.id });

      return extra.reply('✅ Sound sticker sent!');
    } catch (error) {
      console.error('[saudio] error:', error);
      const hint = /no audio/i.test(error.message || '')
        ? 'The video does not seem to have an audio track.'
        : 'Make sure the video has sound and is under 50MB.';
      return extra.reply('❌ Failed to create sound sticker. ' + hint);
    }
  },
};
