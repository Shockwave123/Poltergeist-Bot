/**
 * Sound Sticker support for Baileys (WhatsApp audio stickers).
 *
 * A WhatsApp "sound sticker" is an animated WebP (visual) + an Ogg/Opus audio
 * clip sent together inside a top-level `audioStickerMessage` (proto field 134
 * on `Message`). Stock Baileys (both 6.7.x and 7.0.0-rc) does not know about
 * field 134, so without the protobuf patch below the message is either dropped
 * on receipt or sent as empty. See WhiskeySockets/Baileys#2932.
 *
 * This module:
 *   1. patchBaileysProto(proto) - runtime patch so Baileys can ENCODE field 134
 *      (sending) and DECODE incoming sound stickers instead of dropping them.
 *   2. buildSoundSticker(sock, webpBuffer, audioBuffer) - uploads both parts via
 *      prepareWAMessageMedia/waUploadToServer and assembles the full message.
 *   3. convertVideoToSoundStickerParts(...) - ffmpeg pipeline that turns a video
 *      into (animated WebP <= ~950 KB, Ogg Opus <= 10 s mono 48 kHz).
 *
 * ffmpeg must include libwebp + libopus (ffmpeg-static satisfies this).
 */

const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');
const crypto = require('crypto');
const ffmpegPath = require('ffmpeg-static');
const {
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  downloadContentFromMessage,
} = require('@whiskeysockets/baileys');
const { getTempDir, deleteTempFile } = require('./tempManager');

// Sound-sticker constraints observed on WhatsApp clients
const MAX_AUDIO_SECONDS = 10;
const MAX_STICKER_BYTES = 950 * 1024; // ~950 KB is the practical WebP ceiling

let protoPatched = false;

/**
 * Teach Baileys' protobuf classes about audioStickerMessage (Message field 134)
 * and the embedded audioMessage inside stickerMessage (field 26 wire bytes).
 * Idempotent - safe to call on every boot.
 */
function patchBaileysProto(proto) {
  if (!proto || protoPatched || proto.__audioStickerPatched) return true;
  try {
    const Message = proto.Message;
    if (!Message || !Message.prototype || typeof Message.encode !== 'function') {
      return false;
    }

    // ---- ENCODE: intercept Message.encode and append field 134 when present ----
    const originalEncode = Message.encode.bind(Message);
    Message.encode = function encode(message, writer) {
      const w = originalEncode(message, writer);

      if (message.audioStickerMessage != null) {
        // field 134, wire type 2 (length-delimited) => key = (134 << 3) | 2
        w.uint32((134 << 3) | 2).fork();
        // audioStickerMessage is a FutureProofMessage { message?: Message }
        const wrapper = message.audioStickerMessage;
        if (wrapper && wrapper.message != null) {
          Message.encode(wrapper.message, w.uint32(10).fork()).ldelim();
        }
        w.ldelim();
      }

      return w;
    };

    // Keep decodeObject/fromObject helpers consistent where they exist
    if (typeof Message.decode === 'function' && !Message.__audioStickerDecodePatched) {
      const originalDecode = Message.decode.bind(Message);
      Message.decode = function decode(reader, length) {
        // Stock decode drops field 134 (unknown). Re-parse it manually from the
        // same bytes so incoming sound stickers surface as audioStickerMessage.
        const decoded = originalDecode(reader, length);
        try {
          // Re-read the raw bytes to look for field 134
          const bytes = reader.buf;
          const nested = extractField134(bytes);
          if (nested) decoded.audioStickerMessage = { message: nested };
        } catch (e) {
          // best effort only - never break normal decoding
        }
        return decoded;
      };
      Message.__audioStickerDecodePatched = true;
    }

    proto.__audioStickerPatched = true;
    protoPatched = true;
    return true;
  } catch (error) {
    console.error('[audioSticker] proto patch failed:', error?.message || error);
    return false;
  }
}

/**
 * Scan raw protobuf bytes of a Message for a top-level field 134 and decode the
 * nested Message inside it. Cheap manual varint walk - only used on decode.
 */
function extractField134(buf) {
  try {
    let pos = 0;
    while (pos < buf.length) {
      // read field key varint
      let key = 0, shift = 0, byte;
      do {
        byte = buf[pos++];
        key |= (byte & 0x7f) << shift;
        shift += 7;
      } while (byte & 0x80);
      const fieldNumber = key >>> 3;
      const wireType = key & 0x7;

      if (wireType === 0) {
        // varint - skip
        do { byte = buf[pos++]; } while (byte & 0x80);
      } else if (wireType === 1) {
        pos += 8;
      } else if (wireType === 5) {
        pos += 4;
      } else if (wireType === 2) {
        // length-delimited
        let len = 0, lshift = 0;
        do {
          byte = buf[pos++];
          len |= (byte & 0x7f) << lshift;
          lshift += 7;
        } while (byte & 0x80);
        if (fieldNumber === 134) {
          const slice = buf.slice(pos, pos + len);
          // The wrapper is FutureProofMessage { message = field 1 }
          return decodeFutureProofMessage(slice);
        }
        pos += len;
      } else {
        return null; // unknown wire type - bail
      }
    }
  } catch (e) {
    // ignore
  }
  return null;
}

/** Manually decode FutureProofMessage{ message } -> Message bytes (field 1). */
function decodeFutureProofMessage(buf) {
  try {
    let pos = 0;
    while (pos < buf.length) {
      let key = 0, shift = 0, byte;
      do {
        byte = buf[pos++];
        key |= (byte & 0x7f) << shift;
        shift += 7;
      } while (byte & 0x80);
      const fieldNumber = key >>> 3;
      const wireType = key & 0x7;
      if (wireType === 2) {
        let len = 0, lshift = 0;
        do {
          byte = buf[pos++];
          len |= (byte & 0x7f) << lshift;
          lshift += 7;
        } while (byte & 0x80);
        if (fieldNumber === 1) {
          // nested Message bytes - decode via Baileys proto
          const proto = require('@whiskeysockets/baileys').proto;
          return proto.Message.decode(buf.slice(pos, pos + len));
        }
        pos += len;
      } else if (wireType === 0) {
        do { byte = buf[pos++]; } while (byte & 0x80);
      } else if (wireType === 1) {
        pos += 8;
      } else if (wireType === 5) {
        pos += 4;
      } else {
        return null;
      }
    }
  } catch (e) {
    // ignore
  }
  return null;
}

/**
 * Build and return a ready-to-send sound-sticker message.
 * @param {object} sock Baileys socket (needs waUploadToServer)
 * @param {Buffer} webpBuffer animated WebP visual
 * @param {Buffer} audioBuffer Ogg/Opus audio
 * @param {object} opts { packname, author }
 * @returns WAMessage (send with sock.relayMessage(jid, waMsg.message, ...))
 */
async function buildSoundSticker(sock, webpBuffer, audioBuffer, opts = {}) {
  const proto = require('@whiskeysockets/baileys').proto;
  patchBaileysProto(proto);

  // 1. Upload both media parts
  const visual = await prepareWAMessageMedia(
    { sticker: webpBuffer, isAnimated: true },
    { upload: sock.waUploadToServer }
  );
  const audioMedia = await prepareWAMessageMedia(
    { audio: audioBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: true },
    { upload: sock.waUploadToServer }
  );

  const stickerMessage = visual.stickerMessage;
  const audioMessage = audioMedia.audioMessage;

  if (!stickerMessage || !audioMessage) {
    throw new Error('Media upload failed for sound sticker parts.');
  }

  // 2. Attach audio INSIDE the stickerMessage (field 26 per wire analysis)
  stickerMessage.audioMessage = audioMessage;
  stickerMessage.isAnimated = true;

  // 3. Wrap in audioStickerMessage (field 134)
  return generateWAMessageFromContent(
    opts.jid || '',
    {
      audioStickerMessage: { message: { stickerMessage } },
      messageContextInfo: { messageSecret: crypto.randomBytes(32) },
    },
    { timestamp: new Date() }
  );
}

/**
 * Synthesize a fake 64-sample waveform for audio playback UI.
 */
function fakeWaveform(bars = 64) {
  const arr = [];
  for (let i = 0; i < bars; i++) arr.push(20 + Math.floor(Math.random() * 60));
  return Buffer.from(arr).toString('base64');
}

// ---------------------------------------------------------------------------
// ffmpeg conversion pipeline
// ---------------------------------------------------------------------------

const execPromise = (cmd, timeoutMs = 120000) =>
  new Promise((resolve, reject) => {
    const child = exec(cmd, { timeout: timeoutMs }, (err) => (err ? reject(err) : resolve()));
    child.on('error', reject);
  });

/**
 * Convert a video buffer into sound-sticker parts.
 * @returns {{ webp: Buffer, audio: Buffer }}
 */
async function convertVideoToSoundStickerParts(videoBuffer, opts = {}) {
  const tempDir = getTempDir();
  const stamp = Date.now();
  const input = path.join(tempDir, `ss_in_${stamp}`);
  const webpOut = path.join(tempDir, `ss_vis_${stamp}.webp`);
  const audioOut = path.join(tempDir, `ss_aud_${stamp}.ogg`);
  const files = [input, webpOut, audioOut];

  try {
    fs.writeFileSync(input, videoBuffer);

    const maxSec = Math.min(opts.maxSeconds || MAX_AUDIO_SECONDS, MAX_AUDIO_SECONDS);
    const quality = opts.quality || 60;

    // Visual: 512x512 animated WebP with alpha, capped duration, sized down
    // until under the WhatsApp ceiling.
    let webpBuffer = null;
    for (const cfg of [
      { fps: 15, quality, seconds: maxSec, label: 'standard' },
      { fps: 10, quality: 40, seconds: Math.min(maxSec, 6), label: 'compact' },
      { fps: 8, quality: 25, seconds: Math.min(maxSec, 4), label: 'minimal' },
    ]) {
      const vf = `scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000,fps=${cfg.fps}`;
      const cmd =
        `"${ffmpegPath}" -y -i "${input}" -t ${cfg.seconds} -vf "${vf}" ` +
        `-c:v libwebp -preset default -loop 0 -vsync 0 -pix_fmt yuva420p ` +
        `-quality ${cfg.quality} -compression_level 6 -an "${webpOut}"`;
      try {
        await execPromise(cmd);
        if (fs.existsSync(webpOut) && fs.statSync(webpOut).size > 0) {
          webpBuffer = fs.readFileSync(webpOut);
          if (webpBuffer.length <= MAX_STICKER_BYTES) break; // good enough
        }
      } catch (e) {
        // try next profile
      }
    }

    if (!webpBuffer) throw new Error('Failed to encode the sticker visual.');
    if (webpBuffer.length > MAX_STICKER_BYTES) {
      // Ship it anyway - WhatsApp sometimes accepts larger, but warn
      console.warn(`[audioSticker] visual ${Math.round(webpBuffer.length / 1024)} KB exceeds ${MAX_STICKER_BYTES / 1024} KB target`);
    }

    // Audio: mono 48 kHz Ogg/Opus (WhatsApp voice-note encoding)
    const audioCmd =
      `"${ffmpegPath}" -y -i "${input}" -t ${maxSec} -vn ` +
      `-c:a libopus -b:a 64k -ar 48000 -ac 1 -f ogg "${audioOut}"`;
    await execPromise(audioCmd);
    if (!fs.existsSync(audioOut) || fs.statSync(audioOut).size === 0) {
      throw new Error('The video has no audio track to make a sound sticker from.');
    }
    const audioBuffer = fs.readFileSync(audioOut);

    return { webp: webpBuffer, audio: audioBuffer };
  } finally {
    files.forEach((f) => deleteTempFile(f));
  }
}

/** Download any media message content to a Buffer via downloadContentFromMessage. */
async function downloadQuotedMedia(targetMessage, mediaType) {
  const stream = await downloadContentFromMessage(
    targetMessage.message[mediaType],
    mediaType.replace('Message', '')
  );
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

module.exports = {
  patchBaileysProto,
  buildSoundSticker,
  convertVideoToSoundStickerParts,
  downloadQuotedMedia,
  fakeWaveform,
  MAX_AUDIO_SECONDS,
  MAX_STICKER_BYTES,
};
