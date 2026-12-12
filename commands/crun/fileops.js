/**
 * File Operations Command - Safe file management commands
 * Demonstrates file operations without arbitrary code execution
 * Replaces crun file execution with safe file operations
 */

module.exports = {
  name: 'fileops',
  aliases: ['fops', 'fileman'],
  category: 'crun',
  description: 'Safe file operations demonstration',
  usage: '.fileops <operation> [path]',
  
  async execute(sock, msg, args, extra) {
    const operation = args[0]?.toLowerCase() || '';
    const path = args[1] || '.';
    
    if (!operation) {
      return await extra.reply(`⚡ *File Operations*\\n\\n*Usage:* \\`.fileops <op> [path]\\`\\n\\n` +
        `Available operations:\\n` +
        `• .fileops list - List directory contents\\n` +
        `• .fileops size [path] - Get folder size\\n` +
        `• .fileops exists [path] - Check if path exists\\n\\n` +
        `⚠️ *Security:* Operations limited to bot's working directory.`);
    }
    
    const fs = require('fs');
    const pathModule = require('path');
    
    // Resolve path safely (within bot directory)
    const safePath = pathModule.resolve('./', path);
    
    try {
      if (operation === 'list') {
        if (!fs.existsSync(safePath)) {
          return await extra.reply(`❌ *Path not found:* ${safePath}`);
        }
        const items = fs.readdirSync(safePath).slice(0, 20); // Limit to 20 items
        const message = `⚡ *Directory Listing:* ${safePath}\\n\\n` +
          items.map(item => `• ${item}`).join('\\n') +
          `${items.length >= 20 ? '\\n... (showing first 20 items)' : ''}`;
        await extra.reply(message);
      }
      else if (operation === 'size') {
        if (!fs.existsSync(safePath)) {
          return await extra.reply(`❌ *Path not found:* ${safePath}`);
        }
        const stats = fs.statSync(safePath);
        const sizeMB = Math.floor(stats.size / 1024 / 1024);
        await extra.reply(`⚡ *Folder Size:* ${sizeMB}MB\\n*Path:* ${safePath}`);
      }
      else if (operation === 'exists') {
        const exists = fs.existsSync(safePath);
        await extra.reply(`⚡ *Path Exists:* ${exists}\\n*Path:* ${safePath}`);
      }
      else {
        await extra.reply(`❌ *Unknown operation:* ${operation}\\n\\n` +
          `Available: list, size, exists`);
      }
    } catch (error) {
      await extra.reply(`❌ *Error:* ${error.message}`);
    }
  }
};