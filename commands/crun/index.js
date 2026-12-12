/**
 * Crun Commands Index - Lists available crun-safe commands
 * This replaces the original crun command with safe alternatives
 */

const { getFolderDetails } = require('../../utils/commandPresentation');

module.exports = {
  name: 'crunindex',
  aliases: ['crunlist', 'crunhelp'],
  category: 'crun',
  description: 'List all crun-safe commands',
  usage: '.crunindex',
  
  async execute(sock, msg, args, extra) {
    const folders = getFolderDetails('crun');
    const lines = ['⚡ *Crun-Safe Commands Index*', '', 'Available commands:', '━━━━━━━━━━━━━━━'];
    
    for (const folder of folders) {
      lines.push(`• *${folder.label}* · ${folder.commands.length} commands`);
    }
    
    lines.push('━━━━━━━━━━━━━━━');
    lines.push('', '*Note:* These are safe alternatives to the disabled crun command.');
    lines.push('*Original crun disabled:* Executes native C++ on host (security risk)');
    lines.push('*These alternatives:* Run within Node.js sandbox only.');
    
    await extra.reply(lines.join('\\n'));
  }
};