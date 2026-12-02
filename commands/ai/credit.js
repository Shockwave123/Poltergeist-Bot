/**
 * AI Credits Command - Check remaining credits/tokens for linked AI providers
 * Supports: Google Gemini, OpenRouter, NVIDIA NIM, Z.AI
 */

const axios = require('axios');
const { resolveAiCredentialChain, providerLabel } = require('../../utils/googleAi');

const CREDITS_ENDPOINTS = {
  openrouter: 'https://openrouter.ai/api/v1/credits',
  nvidia: 'https://integrate.api.nvidia.com/v1/credits',
  zai: 'https://api.z.ai/api/paas/v4/user/credits',
};

async function fetchOpenRouterCredits(apiKey) {
  const res = await axios.get(CREDITS_ENDPOINTS.openrouter, {
    headers: { Authorization: 'Bearer ' + apiKey },
    timeout: 15000,
  });
  const d = res.data?.data || {};
  return {
    totalCredits: d.total_credits ?? d.totalCredits ?? d.total ?? null,
    balance: d.balance ?? d.credits ?? d.available ?? null,
    currency: d.currency ?? 'USD',
    raw: d,
  };
}

async function fetchNvidiaCredits(apiKey) {
  const res = await axios.get(CREDITS_ENDPOINTS.nvidia, {
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    timeout: 15000,
  });
  const d = res.data || {};
  return {
    totalCredits: d.total_credits ?? d.totalCredits ?? d.total ?? d.balance ?? null,
    balance: d.balance ?? d.available ?? d.remaining ?? null,
    currency: d.currency ?? 'USD',
    raw: d,
  };
}

async function fetchZaiCredits(apiKey) {
  const res = await axios.get(CREDITS_ENDPOINTS.zai, {
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    timeout: 15000,
  });
  const d = res.data || res.data?.data || {};
  return {
    totalCredits: d.total_credits ?? d.totalCredits ?? d.total ?? d.balance ?? null,
    balance: d.balance ?? d.available ?? d.remaining ?? null,
    currency: d.currency ?? 'USD',
    raw: d,
  };
}

function formatMoney(value) {
  if (value == null) return 'N/A';
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 4,
      maximumFractionDigits: 6,
    }).format(Number(value));
  } catch {
    return String(value);
  }
}

module.exports = {
  name: 'credit',
  aliases: ['credits', 'aicredit', 'aibalance', 'tokenbalance'],
  category: 'ai',
  description: 'Check remaining AI credits/tokens for linked providers (Gemini, OpenRouter, NVIDIA NIM, Z.AI)',
  usage: '.credit | .credits',

  async execute(sock, msg, args, extra) {
    try {
      const userId = extra.sender;
      const chain = resolveAiCredentialChain({ senderId: userId });

      if (!chain.length) {
        return extra.reply(
          '❌ *No AI keys configured!*\n\n' +
          'Configure an AI key first with: `' + (extra.prefix || '.') + 'aikey set <key>`\n\n' +
          'Supported providers: Google Gemini, OpenRouter, NVIDIA NIM, Z.AI'
        );
      }

      const providerEntries = new Map();
      for (const entry of chain) {
        if (!providerEntries.has(entry.provider)) {
          providerEntries.set(entry.provider, entry);
        }
      }

      const lines = [
        '╭───『 💳 *AI CREDITS STATUS* 』───',
        '│',
      ];

      const providerOrder = ['gemini', 'openrouter', 'nvidia', 'zai'];
      const checkedProviders = [...providerOrder].filter((p) => providerEntries.has(p));

      for (const provider of checkedProviders) {
        const entry = providerEntries.get(provider);
        const label = providerLabel(entry.provider);
        const sourceLabel = entry.source === 'personal' ? 'Your key' : 'Global key';

        lines.push('│ 🔸 *' + label + '*');
        lines.push('│   Source: ' + sourceLabel);

        try {
          let credits;
          if (provider === 'openrouter') {
            credits = await fetchOpenRouterCredits(entry.key);
          } else if (provider === 'nvidia') {
            credits = await fetchNvidiaCredits(entry.key);
          } else if (provider === 'zai') {
            credits = await fetchZaiCredits(entry.key);
          } else {
            lines.push('│   Balance: N/A (rate-limited, not credit-based)');
            lines.push('│   Note: Gemini uses RPM/TPD quotas, not credits');
            lines.push('│');
            continue;
          }

          lines.push('│   Total Credits: ' + formatMoney(credits.totalCredits));
          lines.push('│   Remaining Balance: ' + formatMoney(credits.balance));
          lines.push('│   Currency: ' + credits.currency);
        } catch (err) {
          const msgStr = String(err.message || err);
          if (msgStr.includes('401') || msgStr.includes('403') || msgStr.includes('invalid')) {
            lines.push('│   Balance: ❌ Invalid key');
          } else if (msgStr.includes('429') || msgStr.includes('rate limit')) {
            lines.push('│   Balance: ⏳ Rate limited - try again later');
          } else if (msgStr.includes('404') || msgStr.includes('not found')) {
            lines.push('│   Balance: ⚠️ Credits endpoint not available');
          } else {
            lines.push('│   Balance: ⚠️ Unable to fetch (' + msgStr.slice(0, 50) + ')');
          }
        }
        lines.push('│');
      }

      for (const provider of providerOrder) {
        if (!providerEntries.has(provider)) {
          const label = providerLabel(provider);
          lines.push('│ 🔸 *' + label + '*');
          lines.push('│   Balance: Not configured');
          lines.push('│');
        }
      }

      lines.push('├─『 📝 *NOTES* 』──');
      lines.push('│ • Gemini uses rate limits (RPM/TPD), not credit balances');
      lines.push('│ • OpenRouter, NVIDIA NIM and Z.AI show real-time balances');
      lines.push('│ • Balances refresh per API response');
      lines.push('╰───────────────────────────────');

      return extra.reply(lines.join('\n'));

    } catch (error) {
      console.error('[credit] Error:', error);
      return extra.reply('❌ Failed to check AI credits: ' + (error.message || 'Unknown error'));
    }
  }
};