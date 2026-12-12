/**
 * C++ Compilation View Command - Safe alternative to crun
 * Demonstrates C++ code concepts without executing native code
 * Prevents security risks of executing arbitrary C++ on the host
 */

module.exports = {
  name: 'cplus',
  aliases: ['cpp', 'cplusview'],
  category: 'crun',
  description: 'View C++ code execution preview (safe, no native execution)',
  usage: '.cplus <c++ code>',
  ownerOnly: true,
  
  async execute(sock, msg, args, extra) {
    const code = args.join(' ') || '';
    
    if (!code) {
      return await extra.reply(`⚡ *C++ Preview*\\n\\n*Usage:* \\`.cplus <code>\\`\\n\\n` +
        `*Example:*\\n` +
        `\\`.cplus #include<iostream>\\nusing namespace std;\\nint main(){cout<<\\\"Hello!\\\"<<endl;return 0;}\\`\\n\\n` +
        `This command shows C++ code structure without executing native code.\\n` +
        `For actual C++ execution, use external compilers.`);
    }
    
    // Provide a structured preview of the C++ code
    const preview = `⚡ *C++ Code Preview*\\n\\n` +
      `**Input:** \`\`\`cpp\\n${code}\\n\\`\\`\`\\n\\n` +
      `**Analysis:**\\n` +
      `- Code length: ${code.length} characters\\n` +
      `- Has main(): ${code.includes('main(') || code.includes('main (') ? 'Yes' : 'No'}\\n` +
      `- Includes iostream: ${code.includes('iostream') || code.includes('iostream.h') ? 'Yes' : 'No'}\\n` +
      `- Uses namespace std: ${code.includes('using namespace std') ? 'Yes' : 'No'}\\n\\n` +
      `⚠️ *Security Note:* This bot cannot execute native C++ code safely.\\n` +
      `For compilation, use local development environments like: g++, clang++, or online compilers.`;
    
    await extra.reply(prefix);
  }
};