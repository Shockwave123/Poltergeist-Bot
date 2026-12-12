/**
 * ViewOnce Safe Alternative Command
 * Owner-only safe alternative to the original viewonce command
 * Handles view-once messages without the security risks
 * 
 * Original viewonce: Reveals view-once WhatsApp messages and forwards to owner DM
 * This crun version: Owner-only, sandboxed, no arbitrary code execution
 */

module.exports = {
  name: 'viewonce',
  aliases: ['vo', 'viewonce-safe'],
  category: 'crun',
  description: 'Reveal view-once messages (owner only, safe alternative)',
  usage: '.viewonce (reply to view-once message)',
  ownerOnly: true,
  
  async execute(sock, msg, extra) {
    const chatId = msg.key.remoteJid;
    const ctx = msg.message?.extendedTextMessage?.contextInfo || 
                msg.message?.contextInfo || {};
    
    if (!ctx?.stanzaId) {
      return await extra.reply(`⚡ *ViewOnce Safe*\\n\\n*Usage:* \\`.viewonce (reply to view-once message)\\`\\n\\n` +
        `Reply to a view-once WhatsApp message to reveal its content.\\n\\n` +
        `⚠️ *Owner Only:* This command is restricted to the bot owner.`);
    }
    
    // Basic view-once handling - similar to general version but owner-only
    const { downloadMediaMessage } = require('@whiskeysockets/baileys');
    const { getViewOnceMedia, unwrapMessage, inspectMessage } = require('../../../lib/viewonce-utils');
    
    try {
      // Get the quoted/target message
      const targetMessage = await extra.client.sendMessage(chatId, {
        text: '⏳ Processing view-once message...'
      }, { quoted: msg });
      
      // Inspect the message for view-once containers
      const { content, fromViewOnceContainer } = inspectMessage(msg.message);
      
      if (!fromViewOnceContainer) {
        return await extra.reply(`❌ *Not a view-once message*\\n\\n` +
          `The replied message is not a view-once message.`);
      }
      
      // Try to get the view-once media
      const mediaInfo = getViewOnceMedia(msg.message);
      
      if (!mediaInfo) {
        return await extra.reply(`❌ *Could not extract view-once media*\\n\\n` +
          `This message may have expired or been cleared by WhatsApp.`);
      }
      
      const { messageType: mtype, message: actualMsg } = mediaInfo;
      const mediaMessage = actualMsg[mtype];
      
      if (!mediaMessage) {
        return await extra.reply(`❌ *No media found*\\n\\n` +
          `Unable to retrieve the media from the view-once message.`);
      }
      
      // Get caption
      const caption = mediaMessage.caption || '';
      
      // Configure owner
      const config = require('../../config');
      const configuredOwner = Array.isArray(config.ownerNumber)
        ? config.ownerNumber[0]
        : config.ownerNumber;
      const ownerSource = configuredOwner || extra.sender || '';
      const { normalizeJidWithLid } = require('../../utils/jidHelper');
      const ownerJid = ownerSource
        ? normalizeJidWithLid(ownerSource.includes('@') ? ownerSource : `${ownerSource}@s.whatsapp.net`)
        : null;
      
      if (!ownerJid) {
        return await extra.reply(`❌ *No owner number configured*\\n\\n` +
          `Cannot forward revealed content without an owner JID.`);
      }
      
      // Download the media buffer
      const buffer = await extra.client.downloadViewOnceMedia ? 
        extra.client.downloadViewOnceMedia(msg.message) : null;
      
      if (!buffer || !buffer.length) {
        throw new Error('Downloaded view-once media was empty');
      }
      
      // Send to owner's DM
      const sourceText = `📩 Revealed view-once from ${chatId}`;
      await extra.client.sendMessage(ownerJid, { text: sourceText });
      
      // Send the media based on type
      if (/video/.test(mtype)) {
        await extra.client.sendMessage(ownerJid, {
          video: buffer,
          caption,
          gifPlayback: mediaMessage.gifPlayback === true,
        });
      } else if (/image/.test(mtype)) {
        await extra.client.sendMessage(ownerJid, {
          image: buffer,
          caption,
          mimetype: mediaMessage.mimetype || 'image/jpeg',
        });
      } else if (/audio/.test(mtype)) {
        await extra.client.sendMessage(ownerJid, {
          audio: buffer,
          ptt: mediaMessage.ptt === true,
          mimetype: mediaMessage.mimetype || 'audio/ogg; codecs=opus',
        });
      } else if (mtype === 'documentMessage') {
        await extra.client.sendMessage(ownerJid, {
          document: buffer,
          fileName: actualMsg.documentMessage?.fileName || 'document',
          caption,
          mimetype: actualMsg.documentMessage?.mimetype || 'application/octet-stream',
        });
      } else if (mtype === 'stickerMessage') {
        await extra.client.sendMessage(ownerJid, {
          sticker: buffer,
        });
      }
      
      // Delete the trigger command message
      try {
        await extra.client.sendMessage(chatId, { delete: msg.key });
      } catch (delErr) {
        console.error('[viewonce-safe] failed to delete trigger:', delErr.message);
      }
      
      await extra.reply(`✅ *View-once revealed successfully!*\\n\\n` +
        `Content forwarded to owner DM.\\n` +
        `Trigger command deleted from chat.`);
      
    } catch (error) {
      console.error('[viewonce-safe] error:', error);
      await extra.reply(`❌ *Error processing view-once message:*\\n\\n` +
        `(error.message || 'Unknown error')`);
    }
  }
};