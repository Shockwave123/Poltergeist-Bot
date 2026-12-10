/**
 * Message Handler - Processes incoming messages and executes commands
 */

const config = require('./config');
const database = require('./database');
const { loadCommands } = require('./utils/commandLoader');
const { addMessage } = require('./utils/groupstats');
const { jidDecode, jidEncode } = require('@whiskeysockets/baileys');
const fs = require('fs');
const path = require('path');
const axios = require('axios');
const chatbotCmd = require('./commands/admin/chatbot');
const { containsBadWord } = require('./utils/badwords');
const { writeExifImg } = require('./utils/exif');
const { sendVoiceNote } = require('./utils/voiceNote');
const autoChat = require('./utils/autoChat');
const { addMessage: addGroupConversationMessage } = require('./utils/groupConversation');
const { handleGameInput } = require('./utils/funGames');
const afk = require('./utils/afk');

// Group metadata cache to prevent rate limiting
const groupMetadataCache = new Map();
const inFlightMetadata = new Map();
const ownerCache = new Map();
const CACHE_TTL = 5 * 60 * 1000; // 5 minute cache (invalidated on group updates)
const GROUP_CACHE_MAX = 200; // max entries before we evict oldest

// Periodically wipe the cache to prevent unbounded RAM growth
const cacheCleanupTimer = setInterval(() => {
  groupMetadataCache.clear();
  ownerCache.clear();
}, 30 * 60 * 1000); // every 30 minutes
if (typeof cacheCleanupTimer.unref === 'function') cacheCleanupTimer.unref();

// Load all commands
const commands = loadCommands();

const ANTIBADWORD_STICKER_PATH = path.join(__dirname, 'utils', 'galimatde.webp');
const ANTIBADWORD_STICKER_AUTHOR = 'GALI MAT DE BSDK';
let antibadwordStickerCache = null;

const getAntibadwordSticker = async (groupSettings) => {
  if (typeof groupSettings.antibadwordSticker === 'string') {
    const customSticker = Buffer.from(groupSettings.antibadwordSticker, 'base64');
    if (customSticker.length) return customSticker;
  }

  try {
    if (!antibadwordStickerCache && fs.existsSync(ANTIBADWORD_STICKER_PATH)) {
      const raw = fs.readFileSync(ANTIBADWORD_STICKER_PATH);
      antibadwordStickerCache = await writeExifImg(raw, { packname: ANTIBADWORD_STICKER_AUTHOR });
    }
  } catch (e) {
    console.error('[antibadword] sticker load error:', e.message);
  }
  return antibadwordStickerCache;
};

// Unwrap WhatsApp containers (ephemeral, view once, deviceSent, etc.)
const getMessageContent = (msg) => {
  if (!msg || !msg.message) return null;

  let m = msg.message;
  for (let depth = 0; depth < 8 && m && typeof m === 'object'; depth += 1) {
    const inner = m.ephemeralMessage?.message
      || m.viewOnceMessage?.message
      || m.viewOnceMessageV2?.message
      || m.viewOnceMessageV2Extension?.message
      || m.documentWithCaptionMessage?.message
      || m.deviceSentMessage?.message
      || m.associatedChildMessage?.message;
    if (!inner) break;
    m = inner;
  }

  return m;
};

// Synchronous cache lookup for Baileys' cachedGroupMetadata socket option
const getCachedGroupMetadataSync = (groupId) => {
  if (!groupId || !groupId.endsWith('@g.us')) return undefined;
  const cached = groupMetadataCache.get(groupId);
  if (cached && cached.data && Date.now() - cached.timestamp < CACHE_TTL) {
    return cached.data;
  }
  return undefined;
};

const invalidateGroupMetadata = (groupId) => {
  if (groupId) groupMetadataCache.delete(groupId);
};

// Cached group metadata getter with rate limit handling & in-flight deduplication
const getCachedGroupMetadata = async (sock, groupId) => {
  try {
    // Validate group JID before attempting to fetch
    if (!groupId || !groupId.endsWith('@g.us')) {
      return null;
    }

    // Check cache first
    const cached = groupMetadataCache.get(groupId);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL) {
      return cached.data; // Return cached data (even if null for forbidden groups)
    }

    // Deduplicate concurrent metadata requests for the same group
    if (inFlightMetadata.has(groupId)) {
      return await inFlightMetadata.get(groupId);
    }

    const fetchPromise = (async () => {
      try {
        const metadata = await sock.groupMetadata(groupId);

        if (groupMetadataCache.size >= GROUP_CACHE_MAX) {
          const oldestKey = groupMetadataCache.keys().next().value;
          groupMetadataCache.delete(oldestKey);
        }

        groupMetadataCache.set(groupId, {
          data: metadata,
          timestamp: Date.now()
        });

        return metadata;
      } catch (error) {
        if (error.message && (
          error.message.includes('forbidden') ||
          error.message.includes('403') ||
          error.statusCode === 403 ||
          error.output?.statusCode === 403 ||
          error.data === 403
        )) {
          groupMetadataCache.set(groupId, {
            data: null,
            timestamp: Date.now()
          });
          return null;
        }

        const staleCached = groupMetadataCache.get(groupId);
        if (staleCached) return staleCached.data;
        return null;
      } finally {
        inFlightMetadata.delete(groupId);
      }
    })();

    inFlightMetadata.set(groupId, fetchPromise);
    return await fetchPromise;
  } catch (error) {
    return null;
  }
};

// Live group metadata getter (always fresh, no cache) - for admin checks
const getLiveGroupMetadata = async (sock, groupId) => {
  try {
    const metadata = await sock.groupMetadata(groupId);

    if (groupMetadataCache.size >= GROUP_CACHE_MAX && !groupMetadataCache.has(groupId)) {
      const oldestKey = groupMetadataCache.keys().next().value;
      groupMetadataCache.delete(oldestKey);
    }

    groupMetadataCache.set(groupId, {
      data: metadata,
      timestamp: Date.now()
    });

    return metadata;
  } catch (error) {
    const cached = groupMetadataCache.get(groupId);
    if (cached) {
      return cached.data;
    }
    return null;
  }
};

// Alias for backward compatibility (non-admin features use cached)
const getGroupMetadata = getCachedGroupMetadata;

// Helper functions
const isOwner = (sender) => {
  if (!sender) return false;
  if (ownerCache.has(sender)) return ownerCache.get(sender);

  const normalizedSender = normalizeJidWithLid(sender);
  const senderNumber = normalizeJid(normalizedSender);

  const result = config.ownerNumber.some(owner => {
    const normalizedOwner = normalizeJidWithLid(owner.includes('@') ? owner : `${owner}@s.whatsapp.net`);
    const ownerNumber = normalizeJid(normalizedOwner);
    return ownerNumber === senderNumber;
  });

  if (ownerCache.size >= 500) {
    ownerCache.delete(ownerCache.keys().next().value);
  }
  ownerCache.set(sender, result);
  return result;
};

const isMod = (sender) => {
  const number = sender.split('@')[0];
  return database.isModerator(number);
};

// LID mapping cache
const lidMappingCache = new Map();

// Helper to normalize JID to just the number part
const normalizeJid = (jid) => {
  if (!jid) return null;
  if (typeof jid !== 'string') return null;
  
  // Remove device ID if present (e.g., "1234567890:0@s.whatsapp.net" -> "1234567890")
  if (jid.includes(':')) {
    return jid.split(':')[0];
  }
  // Remove domain if present (e.g., "1234567890@s.whatsapp.net" -> "1234567890")
  if (jid.includes('@')) {
    return jid.split('@')[0];
  }
  return jid;
};

// Get LID mapping value from session files
const getLidMappingValue = (user, direction) => {
  if (!user) return null;
  
  const cacheKey = `${direction}:${user}`;
  if (lidMappingCache.has(cacheKey)) {
    return lidMappingCache.get(cacheKey);
  }
  
  const sessionPath = path.join(__dirname, config.sessionName || 'session');
  const suffix = direction === 'pnToLid' ? '.json' : '_reverse.json';
  const filePath = path.join(sessionPath, `lid-mapping-${user}${suffix}`);
  
  if (!fs.existsSync(filePath)) {
    lidMappingCache.set(cacheKey, null);
    return null;
  }
  
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    const value = raw ? JSON.parse(raw) : null;
    lidMappingCache.set(cacheKey, value || null);
    return value || null;
  } catch (error) {
    lidMappingCache.set(cacheKey, null);
    return null;
  }
};

// Normalize JID handling LID conversion
const normalizeJidWithLid = (jid) => {
  if (!jid) return jid;
  
  try {
    const decoded = jidDecode(jid);
    if (!decoded?.user) {
      return `${jid.split(':')[0].split('@')[0]}@s.whatsapp.net`;
    }
    
    let user = decoded.user;
    let server = decoded.server === 'c.us' ? 's.whatsapp.net' : decoded.server;
    
    const mapToPn = () => {
      const pnUser = getLidMappingValue(user, 'lidToPn');
      if (pnUser) {
        user = pnUser;
        server = server === 'hosted.lid' ? 'hosted' : 's.whatsapp.net';
        return true;
      }
      return false;
    };
    
    if (server === 'lid' || server === 'hosted.lid') {
      mapToPn();
    } else if (server === 's.whatsapp.net' || server === 'hosted') {
      mapToPn();
    }
    
    if (server === 'hosted') {
      return jidEncode(user, 'hosted');
    }
    return jidEncode(user, 's.whatsapp.net');
  } catch (error) {
    return jid;
  }
};

// Build comparable JID variants (PN + LID) for matching
const buildComparableIds = (jid) => {
  if (!jid) return [];
  
  try {
    const decoded = jidDecode(jid);
    if (!decoded?.user) {
      return [normalizeJidWithLid(jid)].filter(Boolean);
    }
    
    const variants = new Set();
    const normalizedServer = decoded.server === 'c.us' ? 's.whatsapp.net' : decoded.server;
    
    variants.add(jidEncode(decoded.user, normalizedServer));
    
    const isPnServer = normalizedServer === 's.whatsapp.net' || normalizedServer === 'hosted';
    const isLidServer = normalizedServer === 'lid' || normalizedServer === 'hosted.lid';
    
    if (isPnServer) {
      const lidUser = getLidMappingValue(decoded.user, 'pnToLid');
      if (lidUser) {
        const lidServer = normalizedServer === 'hosted' ? 'hosted.lid' : 'lid';
        variants.add(jidEncode(lidUser, lidServer));
      }
    } else if (isLidServer) {
      const pnUser = getLidMappingValue(decoded.user, 'lidToPn');
      if (pnUser) {
        const pnServer = normalizedServer === 'hosted.lid' ? 'hosted' : 's.whatsapp.net';
        variants.add(jidEncode(pnUser, pnServer));
      }
    }
    
    return Array.from(variants);
  } catch (error) {
    return [jid];
  }
};

// Check if a JID belongs to the bot (handles PN/LID/device IDs)
const isBotJid = (jid, sock) => {
  if (!jid || !sock?.user) return false;
  const botRefs = [sock.user.id, sock.user.lid].filter(Boolean);
  const targetVariants = buildComparableIds(jid);
  return botRefs.some(botRef =>
    buildComparableIds(botRef).some(botVariant => targetVariants.includes(botVariant))
  );
};

// Find participant by either PN JID or LID JID
const findParticipant = (participants = [], userIds) => {
  const targets = (Array.isArray(userIds) ? userIds : [userIds])
    .filter(Boolean)
    .flatMap(id => buildComparableIds(id));
  
  if (!targets.length) return null;
  
  return participants.find(participant => {
    if (!participant) return false;
    
    const participantIds = [
      participant.id,
      participant.lid,
      participant.userJid
    ]
      .filter(Boolean)
      .flatMap(id => buildComparableIds(id));
    
    return participantIds.some(id => targets.includes(id));
  }) || null;
};

const isAdminFromMetadata = (metadata, participant) => {
  if (!participant || !metadata?.participants) return false;
  const foundParticipant = findParticipant(metadata.participants, participant);
  if (!foundParticipant) return false;
  return foundParticipant.admin === 'admin' || foundParticipant.admin === 'superadmin';
};

const isBotAdminFromMetadata = (metadata, sock) => {
  if (!sock?.user?.id || !metadata?.participants) return false;
  const botJids = sock.user.lid ? [sock.user.id, sock.user.lid] : [sock.user.id];
  const participant = findParticipant(metadata.participants, botJids);
  if (!participant) return false;
  return participant.admin === 'admin' || participant.admin === 'superadmin';
};

const isAdmin = async (sock, participant, groupId, groupMetadata = null) => {
  if (!participant || !groupId || !groupId.endsWith('@g.us')) return false;

  let metadata = groupMetadata;
  if (!metadata || !metadata.participants) {
    metadata = await getLiveGroupMetadata(sock, groupId);
  }
  return isAdminFromMetadata(metadata, participant);
};

const isBotAdmin = async (sock, groupId, groupMetadata = null) => {
  if (!sock?.user?.id || !groupId || !groupId.endsWith('@g.us')) return false;

  try {
    let metadata = groupMetadata;
    if (!metadata || !metadata.participants) {
      metadata = await getLiveGroupMetadata(sock, groupId);
    }
    return isBotAdminFromMetadata(metadata, sock);
  } catch (error) {
    return false;
  }
};

const isUrl = (text) => {
  const urlRegex = /(https?:\/\/[^\s]+)/gi;
  return urlRegex.test(text);
};

const hasGroupLink = (text) => {
  const linkRegex = /chat.whatsapp.com\/([0-9A-Za-z]{20,24})/i;
  return linkRegex.test(text);
};

// System JID filter - checks if JID is from broadcast/status/newsletter
const isSystemJid = (jid) => {
  if (!jid) return true;
  return jid.includes('@broadcast') || 
         jid.includes('status.broadcast') || 
         jid.includes('@newsletter') ||
         jid.includes('@newsletter.');
};

// Main message handler
const handleMessage = async (sock, msg) => {
  try {
    // Debug logging to see all messages
    // Debug log removed
    
    if (!msg.message) return;
    
    const from = msg.key.remoteJid;
    
    // System message filter - ignore broadcast/status/newsletter messages
    if (isSystemJid(from)) {
      return; // Silently ignore system messages
    }
    
    // Auto-React System (non-blocking so command replies never stall behind a reaction)
    if (config.autoReact && msg.message && !msg.key.fromMe) {
      try {
        const reactContent = msg.message.ephemeralMessage?.message || msg.message;
        const text =
          reactContent.conversation ||
          reactContent.extendedTextMessage?.text ||
          '';

        const emojis = ['❤️','🔥','👌','💀','😁','✨','👍','🤨','😎','😂','🤝','💫'];
        const mode = config.autoReactMode || 'bot';

        if (mode === 'bot') {
          const prefixList = ['.', '/', '#'];
          if (prefixList.includes(text?.trim()[0])) {
            sock.sendMessage(from, {
              react: { text: '⏳', key: msg.key }
            }).catch(() => {});
          }
        } else if (mode === 'all') {
          const rand = emojis[Math.floor(Math.random() * emojis.length)];
          sock.sendMessage(from, {
            react: { text: rand, key: msg.key }
          }).catch(() => {});
        }
      } catch (e) {
        console.error('[AutoReact Error]', e.message);
      }
    }
    
    // Unwrap containers first
    const content = getMessageContent(msg);
    
    // Still check for actual message content for regular processing
    let actualMessageTypes = [];
    if (content) {
      const allKeys = Object.keys(content);
      const protocolMessages = ['protocolMessage', 'senderKeyDistributionMessage', 'messageContextInfo'];
      actualMessageTypes = allKeys.filter(key => !protocolMessages.includes(key));
    }
    
    const sender = msg.key.fromMe ? sock.user.id.split(':')[0] + '@s.whatsapp.net' : msg.key.participant || msg.key.remoteJid;
    const isGroup = from.endsWith('@g.us');

    // Extract text body up front (0ms) so commands can fast-path past non-command logic
    let body = '';
    if (content) {
      if (content.conversation) {
        body = content.conversation;
      } else if (content.extendedTextMessage) {
        body = content.extendedTextMessage.text || '';
      } else if (content.imageMessage) {
        body = content.imageMessage.caption || '';
      } else if (content.videoMessage) {
        body = content.videoMessage.caption || '';
      } else if (content.documentMessage) {
        body = content.documentMessage.caption || '';
      }
    }
    body = (body || '').trim();

    const isCommand = body.startsWith(config.prefix);
    let args = [];
    let commandName = '';
    let command = null;
    if (isCommand) {
      args = body.slice(config.prefix.length).trim().split(/\s+/);
      commandName = (args.shift() || '').toLowerCase();
      command = commands.get(commandName) || null;
    }

    const groupSettings = isGroup ? database.getGroupSettings(from) : null;
    const needsModerationMeta = Boolean(
      isGroup &&
      !msg.key.fromMe &&
      groupSettings &&
      (groupSettings.antigroupstatus ||
        groupSettings.antisticker ||
        groupSettings.antiall ||
        groupSettings.antitag ||
        groupSettings.antibadword ||
        groupSettings.antigroupmention)
    );
    const needsCommandMeta = Boolean(
      isGroup &&
      command &&
      (command.adminOnly ||
        command.botAdminNeeded ||
        command.groupOnly ||
        command.folder === 'admin' ||
        command.folder === 'fun' ||
        command.name === 'groupinfo' ||
        command.name === 'sudo')
    );

    let groupMetadata = isGroup ? (getCachedGroupMetadataSync(from) || null) : null;
    if (isGroup && !groupMetadata) {
      if (needsModerationMeta || needsCommandMeta || !isCommand) {
        groupMetadata = await getGroupMetadata(sock, from);
      } else {
        // Warm cache in background so sock.sendMessage avoids a synchronous groupMetadata query
        void getCachedGroupMetadata(sock, from);
      }
    }

    // Anti-group status (block group status posts)
    if (isGroup && !msg.key.fromMe && groupSettings.antigroupstatus) {
      try {
        const blocked = await handleAntigroupstatus(sock, msg, groupMetadata, content);
        if (blocked) return;
      } catch (error) {
        console.error('Error in antigroupstatus handler:', error);
      }
    }

    // Anti-sticker (block stickers from non-admins)
    if (isGroup && !msg.key.fromMe && groupSettings.antisticker) {
      try {
        const blocked = await handleAntisticker(sock, msg, groupMetadata, content);
        if (blocked) return;
      } catch (error) {
        console.error('Error in antisticker handler:', error);
      }
    }
    
    // Track group message statistics (cached in memory, debounced write)
    if (isGroup) {
      const ctx = content?.extendedTextMessage?.contextInfo;
      addMessage(from, sender, {
        mentions: ctx?.mentionedJid || [],
        sticker: !!(content?.stickerMessage || msg.message?.stickerMessage),
      });
    }
    
    // Return early for messages with no recognizable content
    if (!content || actualMessageTypes.length === 0) return;
    
    // 🔹 Button response should also check unwrapped content
    const btn = content.buttonsResponseMessage || msg.message?.buttonsResponseMessage;
    if (btn) {
      const buttonId = btn.selectedButtonId;
      const displayText = btn.selectedDisplayText;
      
      // Handle button clicks by routing to commands
      if (buttonId === 'btn_menu') {
        // Execute menu command
        const menuCmd = commands.get('menu');
        if (menuCmd) {
          await menuCmd.execute(sock, msg, [], {
            from,
            sender,
            isGroup,
            groupMetadata,
            isOwner: isOwner(sender),
            isAdmin: await isAdmin(sock, sender, from, groupMetadata),
            isBotAdmin: await isBotAdmin(sock, from, groupMetadata),
            isMod: isMod(sender),
            reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
            react: (emoji) => sock.sendMessage(from, { react: { text: emoji, key: msg.key } })
          });
        }
        return;
      } else if (buttonId === 'btn_ping') {
        // Execute ping command
        const pingCmd = commands.get('ping');
        if (pingCmd) {
          await pingCmd.execute(sock, msg, [], {
            from,
            sender,
            isGroup,
            groupMetadata,
            isOwner: isOwner(sender),
            isAdmin: await isAdmin(sock, sender, from, groupMetadata),
            isBotAdmin: await isBotAdmin(sock, from, groupMetadata),
            isMod: isMod(sender),
            reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
            react: (emoji) => sock.sendMessage(from, { react: { text: emoji, key: msg.key } })
          });
        }
        return;
      } else if (buttonId === 'btn_help') {
        // Execute the detailed help command
        const helpCmd = commands.get('help');
        if (helpCmd) {
          await helpCmd.execute(sock, msg, [], {
            from,
            sender,
            isGroup,
            groupMetadata,
            isOwner: isOwner(sender),
            isAdmin: await isAdmin(sock, sender, from, groupMetadata),
            isBotAdmin: await isBotAdmin(sock, from, groupMetadata),
            isMod: isMod(sender),
            reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
            react: (emoji) => sock.sendMessage(from, { react: { text: emoji, key: msg.key } })
          });
        }
        return;
      }
    }
    
    if (isGroup && !msg.key.fromMe && body && !isCommand) {
      addGroupConversationMessage(from, sender, body);
    }
    
    // Check antiall protection (owner only feature)
    if (isGroup) {
      if (groupSettings.antiall) {
        const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
        const senderIsOwner = isOwner(sender);
        
        if (!senderIsAdmin && !senderIsOwner) {
          const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
          if (botIsAdmin) {
            await sock.sendMessage(from, { delete: msg.key });
            return;
          }
        }
      }
      
      // Anti-tag protection (check BEFORE text check, as tagall can have no text)
      if (groupSettings.antitag && !msg.key.fromMe) {
        const ctx = content.extendedTextMessage?.contextInfo;
        const mentionedJids = ctx?.mentionedJid || [];
        
        const messageText = (
          body ||
          content.imageMessage?.caption ||
          content.videoMessage?.caption ||
          ''
        );
        
        const textMentions = messageText.match(/@[\d+\s\-()~.]+/g) || [];
        const numericMentions = messageText.match(/@\d{10,}/g) || [];
        
        const uniqueNumericMentions = new Set();
        numericMentions.forEach((mention) => {
          const numMatch = mention.match(/@(\d+)/);
          if (numMatch) uniqueNumericMentions.add(numMatch[1]);
        });
        
        const mentionedJidCount = mentionedJids.length;
        const numericMentionCount = uniqueNumericMentions.size;
        const totalMentions = Math.max(mentionedJidCount, numericMentionCount);
        
        if (totalMentions >= 3) {
          try {
            const participants = groupMetadata.participants || [];
            const mentionThreshold = Math.max(3, Math.ceil(participants.length * 0.5));
            const hasManyNumericMentions = numericMentionCount >= 10 ||
              (numericMentionCount >= 5 && numericMentionCount >= mentionThreshold);
            
            if (totalMentions >= mentionThreshold || hasManyNumericMentions) {
              const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
              const senderIsOwner = isOwner(sender);
              
              if (!senderIsAdmin && !senderIsOwner) {
                const action = (groupSettings.antitagAction || 'delete').toLowerCase();
                
                if (action === 'delete') {
                  try {
                    await sock.sendMessage(from, { delete: msg.key });
                    await sock.sendMessage(from, { 
                      text: '⚠️ *Tagall Detected!*',
                      mentions: [sender]
                    }, { quoted: msg });
                  } catch (e) {
                    console.error('Failed to delete tagall message:', e);
                  }
                } else if (action === 'kick') {
                  try {
                    await sock.sendMessage(from, { delete: msg.key });
                  } catch (e) {
                    console.error('Failed to delete tagall message:', e);
                  }
                  
                  const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
                  if (botIsAdmin) {
                    try {
                      await sock.groupParticipantsUpdate(from, [sender], 'remove');
                    } catch (e) {
                      console.error('Failed to kick for antitag:', e);
                    }
                    const usernames = [`@${sender.split('@')[0]}`];
                    await sock.sendMessage(from, {
                      text: `🚫 *Antitag Detected!*\n\n${usernames.join(', ')} has been kicked for tagging all members.`,
                      mentions: [sender],
                    }, { quoted: msg });
                  }
                }
                return;
              }
            }
          } catch (e) {
            console.error('Error during anti-tag enforcement:', e);
          }
        }
      }

      // Antibadword protection
      if (groupSettings.antibadword && !msg.key.fromMe) {
        const messageText = body || content.imageMessage?.caption || content.videoMessage?.caption || '';
        if (messageText) {
          try {
            const blocked = await handleAntibadword(sock, msg, groupMetadata, messageText, sender);
            if (blocked) return;
          } catch (e) {
            console.error('Error in antibadword handler:', e);
          }
        }
      }
    }
    
    // Anti-group mention protection
    if (isGroup && !msg.key.fromMe && groupSettings.antigroupmention) {
      try {
        await handleAntigroupmention(sock, msg, groupMetadata);
      } catch (error) {
        console.error('Error in antigroupmention handler:', error);
      }
    }
    
    // AutoSticker feature - convert images/videos to stickers automatically
    if (isGroup && groupSettings.autosticker && !isCommand) {
      const mediaMessage = content?.imageMessage || content?.videoMessage;
      if (mediaMessage) {
        try {
          const stickerCmd = commands.get('sticker');
          if (stickerCmd) {
            await stickerCmd.execute(sock, msg, [], {
              from,
              sender,
              isGroup,
              groupMetadata,
              isOwner: isOwner(sender),
              isAdmin: isAdminFromMetadata(groupMetadata, sender),
              isBotAdmin: isBotAdminFromMetadata(groupMetadata, sock),
              isMod: isMod(sender),
              reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
              react: (emoji) => sock.sendMessage(from, { react: { text: emoji, key: msg.key } })
            });
            return;
          }
        } catch (error) {
          console.error('[AutoSticker Error]:', error);
        }
      }
    }

    // Non-command interactive handlers (only run when the message is NOT a prefix command)
    if (!isCommand) {
      // Check for active bomb games
      try {
        const bombModule = commands.get('bomb');
        if (bombModule?.gameState?.has(sender) && bombModule.execute) {
          await bombModule.execute(sock, msg, [], {
            from,
            sender,
            isGroup,
            groupMetadata,
            isOwner: isOwner(sender),
            isAdmin: isGroup ? isAdminFromMetadata(groupMetadata, sender) : false,
            isBotAdmin: isGroup ? isBotAdminFromMetadata(groupMetadata, sock) : false,
            isMod: isMod(sender),
            reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
            react: (emoji) => sock.sendMessage(from, { react: { text: emoji, key: msg.key } })
          });
          return;
        }
      } catch (e) {
        // Silently ignore if bomb command doesn't exist or has errors
      }

      // Check for active tictactoe games
      try {
        const tictactoeModule = commands.get('tictactoe');
        if (tictactoeModule?.handleTicTacToeMove) {
          const isInGame = Object.values(tictactoeModule.games || {}).some(room =>
            room.id.startsWith('tictactoe') &&
            [room.game.playerX, room.game.playerO].includes(sender) &&
            room.state === 'PLAYING'
          );

          if (isInGame) {
            const handled = await tictactoeModule.handleTicTacToeMove(sock, msg, {
              from,
              sender,
              isGroup,
              groupMetadata,
              isOwner: isOwner(sender),
              isAdmin: isGroup ? isAdminFromMetadata(groupMetadata, sender) : false,
              isBotAdmin: isGroup ? isBotAdminFromMetadata(groupMetadata, sock) : false,
              isMod: isMod(sender),
              reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
              react: (emoji) => sock.sendMessage(from, { react: { text: emoji, key: msg.key } })
            });
            if (handled) return;
          }
        }
      } catch (e) {
        // Silently ignore if tictactoe command doesn't exist or has errors
      }

      try {
        const handled = await handleGameInput(sock, msg, {
          from,
          sender,
          isGroup,
          groupMetadata,
          isOwner: isOwner(sender),
          reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
        });
        if (handled) return;
      } catch (e) {
        // ignore fun game handler errors
      }

      // AI quiz answers (flashcards quiz session: reply 1-4 without prefix)
      try {
        const flashcardsCmd = commands.get('flashcards');
        if (flashcardsCmd?.handleQuizInput) {
          const handled = await flashcardsCmd.handleQuizInput(sock, msg, {
            from,
            sender,
            reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
          });
          if (handled) return;
        }
      } catch (e) {
        // ignore quiz handler errors
      }

      // Per-chat AI persona: answer plain messages while a persona is active
      try {
        const personaCmd = commands.get('persona');
        if (personaCmd?.isActive && personaCmd.isActive(from) && body) {
          const consumed = await personaCmd.handleChat(sock, msg, body, { from, sender });
          if (consumed) return;
        }
      } catch (e) {
        // ignore persona handler errors
      }

      if (!msg.key.fromMe && body) {
        autoChat.recordMessage(from, body);
      }

      if (!msg.key.fromMe && !isOwner(sender) && autoChat.getActiveChat() === from && body) {
        try {
          await chatbotCmd.handleContinuousChat(sock, msg, body, from);
        } catch (autoChatError) {
          console.error('[autochat] error:', autoChatError.message);
          await sock.sendMessage(from, {
            text: 'I hit a small snag. Send that again in a moment.'
          });
        }
        return;
      }

      if (!msg.key.fromMe && !isGroup && !isOwner(sender) && autoChat.isDmEnabled() && body) {
        await chatbotCmd.handleChat(sock, msg, body, sender);
        return;
      }

      // AFK — one-time reply when owner is away (groups + DMs)
      if (!msg.key.fromMe) {
        if (afk.isEnabled() && afk.isScopeEnabled(isGroup) && !isOwner(sender)) {
          let shouldHandleAfk = false;

          if (!isGroup) {
            shouldHandleAfk = true;
          } else {
            const ctx = content.extendedTextMessage?.contextInfo
              || content.imageMessage?.contextInfo
              || content.videoMessage?.contextInfo
              || content.stickerMessage?.contextInfo;
            const mentionedJids = ctx?.mentionedJid || [];
            const isMentioned = mentionedJids.some(jid => isBotJid(jid, sock));
            const isReplyToBot = ctx?.participant && isBotJid(ctx.participant, sock);
            shouldHandleAfk = isMentioned || isReplyToBot;
          }

          if (shouldHandleAfk) {
            if (afk.shouldNotify(from, sender)) {
              afk.markNotified(from, sender);
              const afkMessage = afk.getMessage();
              if (afk.isVoiceEnabled()) {
                try {
                  await sendVoiceNote(sock, from, afkMessage, msg);
                } catch (voiceError) {
                  console.error('[afk] voice reply error:', voiceError.message);
                  await sock.sendMessage(from, { text: afkMessage }, { quoted: msg });
                }
              } else {
                await sock.sendMessage(from, { text: afkMessage }, { quoted: msg });
              }
            }
            return;
          }
        }
      }

      // Chatbot — respond when bot is @mentioned or user replies to bot
      if (!msg.key.fromMe && isGroup && groupSettings.chatbot) {
        const ctx = content.extendedTextMessage?.contextInfo;
        const mentionedJids = ctx?.mentionedJid || [];
        const isMentioned = mentionedJids.some(jid => isBotJid(jid, sock));
        const isReplyToBot = ctx?.participant && isBotJid(ctx.participant, sock);

        if (isMentioned || isReplyToBot) {
          await chatbotCmd.handleChat(sock, msg, body, sender, { voice: groupSettings.chatbotVoice === true });
          return;
        }
      }

      return;
    }

    // Check if command exists
    if (!command) return;
    
    const senderIsOwner = isOwner(sender);
    const senderIsSudo = database.isSudoUser(sender);

    // Private mode allows sudo users, but owner-only commands remain owner-only.
    if (config.selfMode && !senderIsOwner && !senderIsSudo) {
      return;
    }

    if (config.selfMode && senderIsSudo && !senderIsOwner
      && !database.canSudoUseCommand(command.name)) {
      return sock.sendMessage(from, {
        text: `🔒 Sudo access does not include the .${command.name} command.`
      });
    }
    
    // Permission checks
    if (command.ownerOnly && !senderIsOwner) {
      return sock.sendMessage(from, { text: config.messages.ownerOnly }, { quoted: msg });
    }
    
    if (command.modOnly && !isMod(sender) && !senderIsOwner && !senderIsSudo) {
      return sock.sendMessage(from, { text: '🔒 This command is only for moderators!' }, { quoted: msg });
    }
    
    if (command.groupOnly && !isGroup) {
      return sock.sendMessage(from, { text: config.messages.groupOnly }, { quoted: msg });
    }
    
    if (command.privateOnly && isGroup) {
      return sock.sendMessage(from, { text: config.messages.privateOnly }, { quoted: msg });
    }

    // Fetch live metadata ONCE only for commands that actually enforce admin/bot-admin permissions
    let effectiveMetadata = groupMetadata;
    if (isGroup && (command.adminOnly || command.botAdminNeeded)) {
      effectiveMetadata = await getLiveGroupMetadata(sock, from);
    }

    const senderIsAdmin = isGroup ? isAdminFromMetadata(effectiveMetadata, sender) : false;
    const botIsAdmin = isGroup ? isBotAdminFromMetadata(effectiveMetadata, sock) : false;

    if (command.adminOnly && !senderIsAdmin && !senderIsOwner && !senderIsSudo) {
      return sock.sendMessage(from, { text: config.messages.adminOnly }, { quoted: msg });
    }
    
    if (command.botAdminNeeded && !botIsAdmin) {
      return sock.sendMessage(from, { text: config.messages.botAdminNeeded }, { quoted: msg });
    }
    
    // Auto-typing (non-blocking)
    if (config.autoTyping) {
      sock.sendPresenceUpdate('composing', from).catch(() => {});
    }
    
    // Execute command
    if (config.performance?.verboseLogging) {
      console.log(`Executing command: ${commandName} from ${sender}`);
    }
    
    const mentionedJids = content?.extendedTextMessage?.contextInfo?.mentionedJid || [];
    await command.execute(sock, msg, args, {
      from,
      sender,
      isGroup,
      groupMetadata: effectiveMetadata,
      prefix: config.prefix,
      commandName,
      isOwner: senderIsOwner,
      isAdmin: senderIsAdmin,
      isBotAdmin: botIsAdmin,
      isMod: isMod(sender),
      mentionedJid: mentionedJids,
      reply: (text) => sock.sendMessage(from, { text }, { quoted: msg }),
      react: (emoji) => sock.sendMessage(from, { react: { text: emoji, key: msg.key } })
    });
    
  } catch (error) {
    console.error('Error in message handler:', error);
    
    // Don't send error messages for rate limit errors
    if (error.message && error.message.includes('rate-overlimit')) {
      console.warn('⚠️ Rate limit reached. Skipping error message.');
      return;
    }
    
    try {
      await sock.sendMessage(msg.key.remoteJid, { 
        text: `${config.messages.error}\n\n${error.message}` 
      }, { quoted: msg });
    } catch (e) {
      // Don't log rate limit errors when sending error messages
      if (!e.message || !e.message.includes('rate-overlimit')) {
        console.error('Error sending error message:', e);
      }
    }
  }
};

// Group participant update handler
const handleGroupUpdate = async (sock, update) => {
  try {
    const { id, participants, action } = update;
    
    // Validate group JID before processing
    if (!id || !id.endsWith('@g.us')) {
      return;
    }

    invalidateGroupMetadata(id);
    
    const groupSettings = database.getGroupSettings(id);
    
    if (!groupSettings.welcome && !groupSettings.goodbye) return;
    
    const groupMetadata = await getGroupMetadata(sock, id);
    if (!groupMetadata) return; // Skip if metadata unavailable (forbidden or error)
    
    // Helper to extract participant JID
    const getParticipantJid = (participant) => {
      if (typeof participant === 'string') {
        return participant;
      }
      if (participant && participant.id) {
        return participant.id;
      }
      if (participant && typeof participant === 'object') {
        // Try to find JID in object
        return participant.jid || participant.participant || null;
      }
      return null;
    };
    
    for (const participant of participants) {
      const participantJid = getParticipantJid(participant);
      if (!participantJid) {
        console.warn('Could not extract participant JID:', participant);
        continue;
      }
      
      const participantNumber = participantJid.split('@')[0];
      
      if (action === 'add' && groupSettings.welcome) {
        try {
          // Get user's display name - find participant using phoneNumber or JID
          let displayName = participantNumber;
          
          // Try to find participant in group metadata
          const participantInfo = groupMetadata.participants.find(p => {
            const pId = p.id || p.jid || p.participant;
            const pPhone = p.phoneNumber;
            // Match by JID or phoneNumber
            return pId === participantJid || 
                   pId?.split('@')[0] === participantNumber ||
                   pPhone === participantJid ||
                   pPhone?.split('@')[0] === participantNumber;
          });
          
          // Get phoneNumber JID to fetch contact name
          let phoneJid = null;
          if (participantInfo && participantInfo.phoneNumber) {
            phoneJid = participantInfo.phoneNumber;
          } else {
            // Try to normalize participantJid to phoneNumber format
            // If it's a LID, try to convert to phoneNumber
            try {
              const normalized = normalizeJidWithLid(participantJid);
              if (normalized && normalized.includes('@s.whatsapp.net')) {
                phoneJid = normalized;
              }
            } catch (e) {
              // If normalization fails, try using participantJid directly if it's a valid JID
              if (participantJid.includes('@s.whatsapp.net')) {
                phoneJid = participantJid;
              }
            }
          }
          
          // Try to get contact name from phoneNumber JID
          if (phoneJid) {
            try {
              // Method 1: Try to get from contact store if available
              if (sock.store && sock.store.contacts && sock.store.contacts[phoneJid]) {
                const contact = sock.store.contacts[phoneJid];
                if (contact.notify && contact.notify.trim() && !contact.notify.match(/^\d+$/)) {
                  displayName = contact.notify.trim();
                } else if (contact.name && contact.name.trim() && !contact.name.match(/^\d+$/)) {
                  displayName = contact.name.trim();
                }
              }
              
              // Method 2: Try to fetch contact using onWhatsApp and then check store
              if (displayName === participantNumber) {
                try {
                  await sock.onWhatsApp(phoneJid);
                  
                  // After onWhatsApp, check store again (might populate after check)
                  if (sock.store && sock.store.contacts && sock.store.contacts[phoneJid]) {
                    const contact = sock.store.contacts[phoneJid];
                    if (contact.notify && contact.notify.trim() && !contact.notify.match(/^\d+$/)) {
                      displayName = contact.notify.trim();
                    }
                  }
                } catch (fetchError) {
                  // Silently handle fetch errors
                }
              }
            } catch (contactError) {
              // Silently handle contact errors
            }
          }
          
          // Final fallback: use participantInfo.notify or name if available
          if (displayName === participantNumber && participantInfo) {
            if (participantInfo.notify && participantInfo.notify.trim() && !participantInfo.notify.match(/^\d+$/)) {
              displayName = participantInfo.notify.trim();
            } else if (participantInfo.name && participantInfo.name.trim() && !participantInfo.name.match(/^\d+$/)) {
              displayName = participantInfo.name.trim();
            }
          }
          
          // Get user's profile picture URL
          let profilePicUrl = '';
          try {
            profilePicUrl = await sock.profilePictureUrl(participantJid, 'image');
          } catch (ppError) {
            // If profile picture not available, use default avatar
            profilePicUrl = 'https://img.pyrocdn.com/dbKUgahg.png';
          }
          
          // Get group name and description
          const groupName = groupMetadata.subject || 'the group';
          const groupDesc = groupMetadata.desc || 'No description';
          
          // Get current time string
          const now = new Date();
          const timeString = now.toLocaleTimeString('en-US', { 
            hour: '2-digit', 
            minute: '2-digit',
            hour12: true 
          });
          
          // Create formatted welcome message
          const welcomeMsg = `╭╼━≪•𝙽𝙴𝚆 𝙼𝙴𝙼𝙱𝙴𝚁•≫━╾╮\n┃𝚆𝙴𝙻𝙲𝙾𝙼𝙴: @${displayName} 👋\n┃Member count: #${groupMetadata.participants.length}\n┃𝚃𝙸𝙼𝙴: ${timeString}⏰\n╰━━━━━━━━━━━━━━━╯\n\n*@${displayName}* Welcome to *${groupName}*! 🎉\n*Group 𝙳𝙴𝚂𝙲𝚁𝙸𝙿𝚃𝙸𝙾𝙽*\n${groupDesc}\n\n> *ᴘᴏᴡᴇʀᴇᴅ ʙʏ ${config.botName}*`;
          
          // Construct API URL for welcome image
          const apiUrl = `https://api.some-random-api.com/welcome/img/7/gaming4?type=join&textcolor=white&username=${encodeURIComponent(displayName)}&guildName=${encodeURIComponent(groupName)}&memberCount=${groupMetadata.participants.length}&avatar=${encodeURIComponent(profilePicUrl)}`;
          
          // Download the welcome image
          const imageResponse = await axios.get(apiUrl, { responseType: 'arraybuffer' });
          const imageBuffer = Buffer.from(imageResponse.data);
          
          // Send the welcome image with formatted caption
          await sock.sendMessage(id, { 
            image: imageBuffer,
            caption: welcomeMsg,
            mentions: [participantJid] 
          });
        } catch (welcomeError) {
          // Fallback to text message if image generation fails
          console.error('Welcome image error:', welcomeError);
          let message = groupSettings.welcomeMessage || 'Welcome @user to @group! 👋\nEnjoy your stay!';
          message = message.replace('@user', `@${participantNumber}`);
          message = message.replace('@group', groupMetadata.subject || 'the group');
          
          await sock.sendMessage(id, { 
            text: message, 
            mentions: [participantJid] 
          });
        }
      } else if (action === 'remove' && groupSettings.goodbye) {
        try {
          // Get user's display name - find participant using phoneNumber or JID
          let displayName = participantNumber;
          
          // Try to find participant in group metadata (before they left)
          const participantInfo = groupMetadata.participants.find(p => {
            const pId = p.id || p.jid || p.participant;
            const pPhone = p.phoneNumber;
            // Match by JID or phoneNumber
            return pId === participantJid || 
                   pId?.split('@')[0] === participantNumber ||
                   pPhone === participantJid ||
                   pPhone?.split('@')[0] === participantNumber;
          });
          
          // Get phoneNumber JID to fetch contact name
          let phoneJid = null;
          if (participantInfo && participantInfo.phoneNumber) {
            phoneJid = participantInfo.phoneNumber;
          } else {
            // Try to normalize participantJid to phoneNumber format
            try {
              const normalized = normalizeJidWithLid(participantJid);
              if (normalized && normalized.includes('@s.whatsapp.net')) {
                phoneJid = normalized;
              }
            } catch (e) {
              if (participantJid.includes('@s.whatsapp.net')) {
                phoneJid = participantJid;
              }
            }
          }
          
          // Try to get contact name from phoneNumber JID
          if (phoneJid) {
            try {
              // Method 1: Try to get from contact store if available
              if (sock.store && sock.store.contacts && sock.store.contacts[phoneJid]) {
                const contact = sock.store.contacts[phoneJid];
                if (contact.notify && contact.notify.trim() && !contact.notify.match(/^\d+$/)) {
                  displayName = contact.notify.trim();
                } else if (contact.name && contact.name.trim() && !contact.name.match(/^\d+$/)) {
                  displayName = contact.name.trim();
                }
              }
              
              // Method 2: Try to fetch contact using onWhatsApp and then check store
              if (displayName === participantNumber) {
                try {
                  await sock.onWhatsApp(phoneJid);
                  
                  // After onWhatsApp, check store again
                  if (sock.store && sock.store.contacts && sock.store.contacts[phoneJid]) {
                    const contact = sock.store.contacts[phoneJid];
                    if (contact.notify && contact.notify.trim() && !contact.notify.match(/^\d+$/)) {
                      displayName = contact.notify.trim();
                    }
                  }
                } catch (fetchError) {
                  // Silently handle fetch errors
                }
              }
            } catch (contactError) {
              // Silently handle contact errors
            }
          }
          
          // Final fallback: use participantInfo.notify or name if available
          if (displayName === participantNumber && participantInfo) {
            if (participantInfo.notify && participantInfo.notify.trim() && !participantInfo.notify.match(/^\d+$/)) {
              displayName = participantInfo.notify.trim();
            } else if (participantInfo.name && participantInfo.name.trim() && !participantInfo.name.match(/^\d+$/)) {
              displayName = participantInfo.name.trim();
            }
          }
          
          // Get user's profile picture URL
          let profilePicUrl = '';
          try {
            profilePicUrl = await sock.profilePictureUrl(participantJid, 'image');
          } catch (ppError) {
            // If profile picture not available, use default avatar
            profilePicUrl = 'https://img.pyrocdn.com/dbKUgahg.png';
          }
          
          // Get group name and description
          const groupName = groupMetadata.subject || 'the group';
          const groupDesc = groupMetadata.desc || 'No description';
          
          // Get current time string
          const now = new Date();
          const timeString = now.toLocaleTimeString('en-US', { 
            hour: '2-digit', 
            minute: '2-digit',
            hour12: true 
          });
          
          // Create simple goodbye message
          const goodbyeMsg = `Goodbye @${displayName} 👋 We will never miss you!`;
          
          // Construct API URL for goodbye image (using leave type)
          const apiUrl = `https://api.some-random-api.com/welcome/img/7/gaming4?type=leave&textcolor=white&username=${encodeURIComponent(displayName)}&guildName=${encodeURIComponent(groupName)}&memberCount=${groupMetadata.participants.length}&avatar=${encodeURIComponent(profilePicUrl)}`;
          
          // Download the goodbye image
          const imageResponse = await axios.get(apiUrl, { responseType: 'arraybuffer' });
          const imageBuffer = Buffer.from(imageResponse.data);
          
          // Send the goodbye image with caption
          await sock.sendMessage(id, { 
            image: imageBuffer,
            caption: goodbyeMsg,
            mentions: [participantJid] 
          });
        } catch (goodbyeError) {
          // Fallback to simple goodbye message
          console.error('Goodbye error:', goodbyeError);
          const goodbyeMsg = `Goodbye @${participantNumber} 👋 We will never miss you! 💀`;
          
          await sock.sendMessage(id, { 
            text: goodbyeMsg, 
            mentions: [participantJid] 
          });
        }
      }
    }
  } catch (error) {
    // Silently handle forbidden errors and other group metadata errors
    if (error.message && (
      error.message.includes('forbidden') || 
      error.message.includes('403') ||
      error.statusCode === 403 ||
      error.output?.statusCode === 403 ||
      error.data === 403
    )) {
      // Silently skip forbidden groups
      return;
    }
    // Only log non-forbidden errors
    if (!error.message || !error.message.includes('forbidden')) {
      console.error('Error handling group update:', error);
    }
  }
};

// Detect WhatsApp group status posts (groupStatusMessage / groupStatusMessageV2)
const isGroupStatusPost = (msg, content) => {
  const unwrapped = content || getMessageContent(msg);
  return !!(
    unwrapped?.groupStatusMessage ||
    unwrapped?.groupStatusMessageV2 ||
    msg.message?.groupStatusMessage ||
    msg.message?.groupStatusMessageV2
  );
};

// Anti-group status handler
const handleAntigroupstatus = async (sock, msg, groupMetadata, content) => {
  try {
    const from = msg.key.remoteJid;
    const sender = msg.key.participant || msg.key.remoteJid;

    const groupSettings = database.getGroupSettings(from);
    if (!groupSettings.antigroupstatus) return false;
    if (!isGroupStatusPost(msg, content)) return false;

    // TESTING: admins/owners not exempt — remove this block later
    // const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
    // const senderIsOwner = isOwner(sender);
    // if (senderIsAdmin || senderIsOwner) return false;

    const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
    const action = (groupSettings.antigroupstatusAction || 'delete').toLowerCase();

    try {
      await sock.sendMessage(from, { delete: msg.key });
    } catch (e) {
      console.error('Failed to delete group status post:', e);
    }

    if (action === 'kick' && botIsAdmin) {
      try {
        await sock.groupParticipantsUpdate(from, [sender], 'remove');
        await sock.sendMessage(from, {
          text: '📵 *Anti Group Status!* @user was kicked for posting a group status.',
          mentions: [sender]
        }, { quoted: msg });
      } catch (e) {
        console.error('Failed to kick for antigroupstatus:', e);
      }
    } else {
      try {
        await sock.sendMessage(from, {
          text: '📵 *Anti Group Status!* Group status removed.',
          mentions: [sender]
        }, { quoted: msg });
      } catch (e) {
        console.error('Failed to notify antigroupstatus:', e);
      }
    }

    return true;
  } catch (error) {
    console.error('Error in antigroupstatus handler:', error);
    return false;
  }
};

// Antibadword handler
const handleAntibadword = async (sock, msg, groupMetadata, userMessage, sender) => {
  try {
    const from = msg.key.remoteJid;
    const groupSettings = database.getGroupSettings(from);
    if (!groupSettings.antibadword) return false;
    if (!containsBadWord(userMessage, groupSettings.antibadwordWords)) return false;

    const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
    const senderIsOwner = isOwner(sender);
    if (senderIsAdmin || senderIsOwner) return false;

    const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
    if (!botIsAdmin) return false;

    try {
      await sock.sendMessage(from, { delete: msg.key });
    } catch (e) {
      console.error('Failed to delete badword message:', e);
      return false;
    }

    const action = (groupSettings.antibadwordAction || 'delete').toLowerCase();
    const defaultMaxWarnings = config.maxWarnings || 3;

    if (action === 'kick') {
      try {
        await sock.groupParticipantsUpdate(from, [sender], 'remove');
        await sock.sendMessage(from, {
          text: '🚫 *Antibadword!* @user was kicked for using bad words.',
          mentions: [sender],
        }, { quoted: msg });
      } catch (e) {
        console.error('Failed to kick for antibadword:', e);
      }
    } else if (action === 'warn') {
      const result = database.addWarning(from, sender, 'Bad words');
      const maxWarnings = result.maxWarnings || defaultMaxWarnings;
      if (result.count >= maxWarnings) {
        try {
          await sock.groupParticipantsUpdate(from, [sender], 'remove');
          database.clearWarnings(from, sender);
          await sock.sendMessage(from, {
            text: `🚫 *Antibadword!* @user was kicked after ${maxWarnings} warnings.`,
            mentions: [sender],
          }, { quoted: msg });
        } catch (e) {
          console.error('Failed to kick after antibadword warnings:', e);
        }
      } else {
        await sock.sendMessage(from, {
          text: `⚠️ *Antibadword!* @user warning ${result.count}/${maxWarnings} for bad words.`,
          mentions: [sender],
        }, { quoted: msg });
      }
    } else {
      const sticker = await getAntibadwordSticker(groupSettings);
      if (sticker) {
        await sock.sendMessage(from, { sticker }, { quoted: msg });
      }
    }

    return true;
  } catch (error) {
    console.error('Error in antibadword handler:', error);
    return false;
  }
};

// Antisticker handler
const handleAntisticker = async (sock, msg, groupMetadata, content) => {
  try {
    const from = msg.key.remoteJid;
    const sender = msg.key.participant || msg.key.remoteJid;

    const groupSettings = database.getGroupSettings(from);
    if (!groupSettings.antisticker) return false;

    const unwrapped = content || getMessageContent(msg);
    const isSticker = !!(unwrapped?.stickerMessage || msg.message?.stickerMessage);
    if (!isSticker) return false;

    const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
    const senderIsOwner = isOwner(sender);
    if (senderIsAdmin || senderIsOwner) return false;

    const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
    const action = (groupSettings.antistickerAction || 'delete').toLowerCase();

    try {
      await sock.sendMessage(from, { delete: msg.key });
    } catch (e) {
      console.error('Failed to delete sticker for antisticker:', e);
    }

    if (action === 'kick' && botIsAdmin) {
      try {
        await sock.groupParticipantsUpdate(from, [sender], 'remove');
      } catch (e) {
        console.error('Failed to kick for antisticker:', e);
      }
    }

    return true;
  } catch (error) {
    console.error('Error in antisticker handler:', error);
    return false;
  }
};

// Antilink handler
const handleAntilink = async (sock, msg, groupMetadata) => {
  try {
    const from = msg.key.remoteJid;
    const sender = msg.key.participant || msg.key.remoteJid;
    
    const groupSettings = database.getGroupSettings(from);
    if (!groupSettings.antilink) return;
    
    const body = msg.message?.conversation || 
                  msg.message?.extendedTextMessage?.text || 
                  msg.message?.imageMessage?.caption || 
                  msg.message?.videoMessage?.caption || '';
    
    // Comprehensive link detection - matches links with or without protocols
    // Matches: https://t.me/..., http://wa.me/..., t.me/..., wa.me/..., google.com, telegram.com, etc.
    // Pattern breakdown:
    // 1. (https?:\/\/)? - Optional http:// or https://
    // 2. ([a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]*\.)+[a-zA-Z]{2,} - Domain pattern (e.g., google.com, t.me)
    // 3. (\/[^\s]*)? - Optional path after domain
    const linkPattern = /(https?:\/\/)?([a-zA-Z0-9][a-zA-Z0-9-]*[a-zA-Z0-9]*\.)+[a-zA-Z]{2,}(\/[^\s]*)?/i;
    
    // Check for any links (with or without protocol)
    if (linkPattern.test(body)) {
              const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
      const senderIsOwner = isOwner(sender);
      
      if (senderIsAdmin || senderIsOwner) return;
      
      const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
      const action = (groupSettings.antilinkAction || 'delete').toLowerCase();
      
      if (action === 'kick' && botIsAdmin) {
        try {
          await sock.sendMessage(from, { delete: msg.key });
          await sock.groupParticipantsUpdate(from, [sender], 'remove');
          await sock.sendMessage(from, { 
            text: `🔗 Anti-link triggered. Link removed.`,
            mentions: [sender]
          }, { quoted: msg });
        } catch (e) {
          console.error('Failed to kick for antilink:', e);
        }
      } else {
        // Default: delete message
        try {
          await sock.sendMessage(from, { delete: msg.key });
          await sock.sendMessage(from, { 
            text: `🔗 Anti-link triggered. Link removed.`,
            mentions: [sender]
          }, { quoted: msg });
        } catch (e) {
          console.error('Failed to delete message for antilink:', e);
        }
      }
    }
  } catch (error) {
    console.error('Error in antilink handler:', error);
  }
};


// Anti-group mention handler
const handleAntigroupmention = async (sock, msg, groupMetadata) => {
  try {
    const from = msg.key.remoteJid;
    const sender = msg.key.participant || msg.key.remoteJid;
    
    const groupSettings = database.getGroupSettings(from);
    
    // Debug logging to confirm handler is being called
    if (groupSettings.antigroupmention) {
      // Debug log removed
      // Log simplified message info instead of full structure to avoid huge logs
      // Debug log removed
    }
    
    if (!groupSettings.antigroupmention) return;
    
    // Check if this is a forwarded status message that mentions the group
    // Comprehensive detection for various status mention message types
    let isForwardedStatus = false;
    
    if (msg.message) {
      // Direct checks for known status mention message types
      isForwardedStatus = isForwardedStatus || !!msg.message.groupStatusMentionMessage;
      isForwardedStatus = isForwardedStatus || 
        (msg.message.protocolMessage && msg.message.protocolMessage.type === 25); // STATUS_MENTION_MESSAGE
      
      // Check for forwarded newsletter info in various message types
      isForwardedStatus = isForwardedStatus || 
        (msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo && 
         msg.message.extendedTextMessage.contextInfo.forwardedNewsletterMessageInfo);
      isForwardedStatus = isForwardedStatus || 
        (msg.message.conversation && msg.message.contextInfo && 
         msg.message.contextInfo.forwardedNewsletterMessageInfo);
      isForwardedStatus = isForwardedStatus || 
        (msg.message.imageMessage && msg.message.imageMessage.contextInfo && 
         msg.message.imageMessage.contextInfo.forwardedNewsletterMessageInfo);
      isForwardedStatus = isForwardedStatus || 
        (msg.message.videoMessage && msg.message.videoMessage.contextInfo && 
         msg.message.videoMessage.contextInfo.forwardedNewsletterMessageInfo);
      isForwardedStatus = isForwardedStatus || 
        (msg.message.contextInfo && msg.message.contextInfo.forwardedNewsletterMessageInfo);
      
      // Generic check for any forwarded message
      if (msg.message.contextInfo) {
        const ctx = msg.message.contextInfo;
        isForwardedStatus = isForwardedStatus || !!ctx.isForwarded;
        isForwardedStatus = isForwardedStatus || !!ctx.forwardingScore;
        // Additional check for forwarded status specifically
        isForwardedStatus = isForwardedStatus || !!ctx.quotedMessageTimestamp;
      }
      
      // Additional checks for forwarded messages
      if (msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo) {
        const extCtx = msg.message.extendedTextMessage.contextInfo;
        isForwardedStatus = isForwardedStatus || !!extCtx.isForwarded;
        isForwardedStatus = isForwardedStatus || !!extCtx.forwardingScore;
      }
    }
    
    // Additional debug logging for detection
    if (groupSettings.antigroupmention) {
      // Debug log removed
    }
    
    // Additional debug logging to help identify message structure
    if (groupSettings.antigroupmention) {
      // Debug log removed
      // Debug log removed
      if (msg.message) {
        // Debug log removed
        // Log specific message types that might indicate a forwarded status
        if (msg.message.protocolMessage) {
          // Debug log removed
        }
        if (msg.message.contextInfo) {
          // Debug log removed
        }
        if (msg.message.extendedTextMessage && msg.message.extendedTextMessage.contextInfo) {
          // Debug log removed
        }
      }
    }
    
    // Debug logging for detection
    if (groupSettings.antigroupmention) {
      // Debug log removed
    }
    
    if (isForwardedStatus) {
      if (groupSettings.antigroupmention) {
        // Process forwarded status message
      }
      
      const senderIsAdmin = await isAdmin(sock, sender, from, groupMetadata);
      const senderIsOwner = isOwner(sender);
      
      if (groupSettings.antigroupmention) {
        // Debug log removed
      }
      
      // Don't act on admins or owners
      if (senderIsAdmin || senderIsOwner) return;
      
      const botIsAdmin = await isBotAdmin(sock, from, groupMetadata);
      const action = (groupSettings.antigroupmentionAction || 'delete').toLowerCase();
      
      if (groupSettings.antigroupmention) {
        // Debug log removed
      }
      
      if (action === 'kick' && botIsAdmin) {
        try {
          if (groupSettings.antigroupmention) {
            // Delete and kick user
          }
          await sock.sendMessage(from, { delete: msg.key });
          await sock.groupParticipantsUpdate(from, [sender], 'remove');
          // Silent removal
        } catch (e) {
          console.error('Failed to kick for antigroupmention:', e);
        }
      } else {
        // Default: delete message
        try {
          if (groupSettings.antigroupmention) {
            // Delete message
          }
          await sock.sendMessage(from, { delete: msg.key });
          // Silent deletion
        } catch (e) {
          console.error('Failed to delete message for antigroupmention:', e);
        }
      }
    } else if (groupSettings.antigroupmention) {
      // Debug log removed
    }
  } catch (error) {
    console.error('Error in antigroupmention handler:', error);
  }
};


// Anti-call feature initializer
const initializeAntiCall = (sock) => {
  // Anti-call feature - reject and block incoming calls
  sock.ev.on('call', async (calls) => {
    try {
      // Reload config to get fresh settings
      delete require.cache[require.resolve('./config')];
      const config = require('./config');
      
      if (!config.defaultGroupSettings.anticall) return;

      for (const call of calls) {
        if (call.status === 'offer') {
          // Reject the call
          await sock.rejectCall(call.id, call.from);

          // Block the caller
          await sock.updateBlockStatus(call.from, 'block');

          // Notify user
          await sock.sendMessage(call.from, {
            text: '🚫 Calls are not allowed. You have been blocked.'
          });
        }
      }
    } catch (err) {
      console.error('[ANTICALL ERROR]', err);
    }
  });
};

module.exports = {
  handleMessage,
  handleGroupUpdate,
  handleAntilink,
  handleAntibadword,
  handleAntisticker,
  handleAntigroupstatus,
  handleAntigroupmention,
  initializeAntiCall,
  isOwner,
  isAdmin,
  isBotAdmin,
  isMod,
  getGroupMetadata,
  getCachedGroupMetadataSync,
  invalidateGroupMetadata,
  findParticipant,
  // Used by the health monitor to free RAM without restarting the bot
  clearCaches: () => {
    try {
      groupMetadataCache.clear();
      inFlightMetadata.clear();
      ownerCache.clear();
      antibadwordStickerCache = null;
      return true;
    } catch (error) {
      console.error('[handler] cache clear failed:', error.message);
      return false;
    }
  }
};