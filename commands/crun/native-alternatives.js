/**
 * Native Alternatives Command
 * Shows what can't be done with native Node.js and what alternatives exist
 * Educational command for developers
 */

module.exports = {
  name: 'native-alt',
  aliases: ['nat-alternatives', 'node-limitations'],
  category: 'crun',
  description: 'Show Node.js limitations and alternatives',
  usage: '.native-alt',
  
  async execute(sock, msg, args, extra) {
    const message = `⚡ *Node.js Limitations & Alternatives*\\n\\n` +
      `*What Node.js CANNOT do natively:*\\n\\n` +
      `• ❌ Execute arbitrary C++ code on host (security risk)\\n` +
      `• ❌ Access system hardware directly\\n` +
      `• ❌ Modify running process memory\\n` +
      `• ❌ Spawn background processes without restrictions\\n` +
      `• ❌ Access other apps' data\\n` +
      `• ❌ Network raw sockets without WHISPISOCKETS\\n\\n` +
      `*Safe Alternatives This Bot Provides:*\\n\\n` +
      `• ✅ C++ code analysis (viewcpp command)\\n` +
      `• ✅ System info (systeminfo command)\\n` +
      `• ✅ File operations within sandbox (fileops command)\\n` +
      `• ✅ Command registration & management\\n` +
      `• ✅ AI key management\\n` +
      `• ✅ Group moderation tools\\n\\n` +
      `*For Full Host Access:*\\n\\n` +
      `• Use local terminal/command prompt directly\\n` +
      `• Use dedicated C++ compilers (g++, clang++)\\n` +
      `• Use system administration tools appropriately\\n\\n` +
      `⚠️ *Security Warning:* The crun command was disabled because it\\n` +
      `executes native C++ on the bot host, which poses security risks.\\n` +
      `These alternatives provide safe, sandboxed equivalents.`;
    
    await extra.reply(message);
  }
};