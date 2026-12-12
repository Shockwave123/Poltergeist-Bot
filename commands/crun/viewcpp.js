/**
 * View C++ Code Alternate Command
 * Safe alternative to the original crun command
 * Shows code structure and preview without executing native C++
 * 
 * Original crun errors fixed: No g++ compilation, no native code execution
 * Uses Node.js string analysis instead
 */

module.exports = {
  name: 'viewcpp',
  aliases: ['vcpp', 'codeview'],
  category: 'crun',
  description: 'Safe C++ code preview and analysis',
  usage: '.viewcpp <c++ code>',
  
  async execute(sock, msg, args, extra) {
    const code = args.join(' ') || '';
    
    if (!code) {
      return await extra.reply(`⚡ *C++ Code View*\\n\\n*Usage:* \\`.viewcpp <code>\\`\\n\\n` +
        `*Example:*\\n` +
        `\\`.viewcpp #include<iostream>\\nusing namespace std;\\nint main(){cout<<\\\"Hello!\\\"<<endl;return 0;}\\`\\n\\n` +
        `Paste C++ code to see structural analysis.`);
    }
    
    // Safe analysis - no native execution
    const analysis = [
      `⚡ *C++ Code Analysis*\\n\\n`,
      `**Raw Code (${code.length} chars):**\\n`,
      `\`\`\`cpp\\n${code.substring(0, 500)}${code.length > 500 ? '...(truncated)' : ''}\\n\\`\\`\`\\n\\n`,
      `**Structure:**\\n`,
      `- Has main function: ${code.includes('main(') || code.includes('main (') ? 'Yes' : 'No'}\\n`,
      `- Includes iostream: ${code.includes('#include') && code.includes('iostream') ? 'Yes' : 'No'}\\n`,
      `- Uses namespace std: ${code.includes('using namespace std') ? 'Yes' : 'No'}\\n`,
      `- Has #include directives: ${code.match(/#include/g)?.length || 0} includes\\n`,
      `- Has loops (for/while): ${/(for|while)\s*\\}/.test(code) ? 'Yes' : 'No'}\\n`,
      `- Has conditionals (if/else): ${/(if|else)/.test(code) ? 'Yes' : 'No'}\\n\\n`,
      `⚠️ *Security:* No native code execution. Analysis only.\\n`,
      `For actual compilation, use: g++, clang++, or online IDEs like replit.`
    ].join('\\n');
    
    await extra.reply(analysis);
  }
};