/**
 * System Information Command - Safe host info display
 * Shows system information without executing native code
 * Replaces crun functionality with safe alternatives
 */

module.exports = {
  name: 'systeminfo',
  aliases: ['sysinfo', 'hostinfo'],
  category: 'crun',
  description: 'Display system information safely',
  usage: '.systeminfo',
  
  async execute(sock, msg, args, extra) {
    // Get available system info safely within Node.js limits
    const os = require('os');
    const fs = require('fs');
    
    const info = {
      platform: os.platform(),
      arch: os.arch(),
      totalMemory: os.totalmem(),
      freeMemory: os.freemem(),
      hostname: os.hostname(),
      type: os.type(),
      release: os.release(),
      uptime: Math.floor(os.uptime()),
    };
    
    // Get disk usage for root if accessible
    let diskInfo = '';
    try {
      const stats = fs.statfs ? fs.statfs('/') : null;
      if (stats && stats.blockSize) {
        const total = Math.floor(stats.blockSize * stats.blocks / 1024 / 1024);
        const free = Math.floor(stats.blockSize * stats.bfree / 1024 / 1024);
        diskInfo = `• Total Disk: ${total}MB\\n• Free Disk: ${free}MB\\n`;
      }
    } catch (e) {
      // statfs not available, skip disk info
    }
    
    const message = `⚡ *System Information*\\n\\n` +
      `• *Platform:* ${info.platform}\\n` +
      `• *Architecture:* ${info.arch}\\n` +
      `• *Hostname:* ${info.hostname}\\n` +
      `• *OS Type:* ${info.type}\\n` +
      `• *OS Release:* ${info.release}\\n` +
      `• *Uptime:* ${info.uptime} seconds\\n\\n` +
      `${diskInfo}` +
      `• *Total Memory:* ${Math.floor(info.totalMemory / 1024 / 1024)}MB\\n` +
      `• *Free Memory:* ${Math.floor(info.freeMemory / 1024 / 1024)}MB\\n\\n` +
      `⚠️ *Note:* Detailed host inspection limited by Node.js sandbox.\\n` +
      `For full system analysis, use local terminal commands.`;
    
    await extra.reply(message);
  }
};