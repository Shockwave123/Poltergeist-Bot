/**
 * AI Credits Command - Check remaining credits/tokens/usage for linked AI providers
 * Supports: Google Gemini, OpenRouter, NVIDIA NIM, Z.AI
 */

const axios = require('axios');
const { resolveAiCredentialChain, providerLabel, getProviderUsage } = require('../../utils/googleAi');

// Shared axios instance with connection pooling for credit API calls
const creditAxios = axios.create({
  timeout: 15000,
  httpAgent: new (require('http').Agent)({ keepAlive: true, maxSockets: 10, maxFreeSockets: 5 }),
  httpsAgent: new (require('https').Agent)({ keepAlive: true, maxSockets: 10, maxFreeSockets: 5 }),
});

const CREDITS_ENDPOINTS = {
  openrouter: 'https://openrouter.ai/api/v1/key', // per-key info (works with normal API key)
  zai: 'https://api.z.ai/api/paas/v4/user/credit_grants',
};

async function fetchOpenRouterInfo(apiKey) {
  // GET /api/v1/key - works with normal API key, returns usage/limits
  const res = await creditAxios.get(CREDITS_ENDPOINTS.openrouter, {
    headers: { Authorization: 'Bearer ' + apiKey },
    timeout: 15000,
  });
  const d = res.data?.data || {};
  return {
    label: d.label || '',
    isFreeTier: d.is_free_tier === true,
    limitUsd: d.limit ?? null, // spending cap in USD (null = unlimited)
    limitRemainingUsd: d.limit_remaining ?? null,
    limitReset: d.limit_reset ?? null, // 'weekly' | 'monthly' | null
    usageAllTime: d.usage ?? 0,
    usageDaily: d.usage_daily ?? 0,
    usageWeekly: d.usage_weekly ?? 0,
    usageMonthly: d.usage_monthly ?? 0,
    raw: d,
  };
}

async function fetchZaiCredits(apiKey) {
  // Z.AI uses credit_grants endpoint for balance info
  const res = await creditAxios.get(CREDITS_ENDPOINTS.zai, {
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    timeout: 15000,
  });
  // response: { code: 200, msg: "...", data: [{ credit: 1000, used_credit: 123, expired_at: ... }, ...] }
  const grants = (res.data?.data || res.data || []);
  const total = grants.reduce((sum, g) => sum + (Number(g.credit || g.total || g.amount || 0)), 0);
  const used = grants.reduce((sum, g) => sum + (Number(g.used_credit || g.used || g.consumed || 0)), 0);
  return {
    totalCredits: total || null,
    balance: (total - used) || null,
    currency: 'credits',
    raw: grants,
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

function formatNumber(value) {
  if (value == null) return 'N/A';
  return Number(value).toLocaleString();
}

function formatUsageRow(label, used, limit) {
  if (limit == null || limit <= 0) return `│   ${label}: ${formatNumber(used)} (unlimited)`;
  const pct = limit > 0 ? Math.round((used / limit) * 100) : 0;
  return `│   ${label}: ${formatNumber(used)} / ${formatNumber(limit)} (${pct}%)`;
}

function formatResetMs(resetsAtMs) {
  if (!resetsAtMs) return '';
  const remainingMs = resetsAtMs - Date.now();
  if (remainingMs <= 0) return '│   ⏰ Daily reset: now';
  const hrs = Math.floor(remainingMs / 3600000);
  const mins = Math.floor((remainingMs % 3600000) / 60000);
  if (hrs > 0) return `│   ⏰ Daily reset in: ${hrs}h ${mins}m (midnight Pacific)`;
  if (mins > 0) return `│   ⏰ Daily reset in: ${mins}m (midnight Pacific)`;
  return '│   ⏰ Daily reset in: <1m (midnight Pacific)';
}

module.exports = {
  name: 'credit',
  aliases: ['credits', 'aicredit', 'aibalance', 'tokenbalance'],
  category: 'ai',
  description: 'Check remaining AI credits/tokens/usage for linked providers (Gemini, OpenRouter, NVIDIA NIM, Z.AI)',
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
          const usage = getProviderUsage(provider);

          // ---- Providers WITHOUT a real-time balance API ----
          if (provider === 'gemini' || provider === 'nvidia') {
            const rpmPct = usage.rpm.limit > 0 ? Math.round((usage.rpm.used / usage.rpm.limit) * 100) : 0;
            const tpmPct = usage.tpm.limit > 0 ? Math.round((usage.tpm.used / usage.tpm.limit) * 100) : 0;
            const rpdPct = usage.rpd.limit > 0 ? Math.round((usage.rpd.used / usage.rpd.limit) * 100) : 0;

            lines.push('│   ⚡ *Rate-Limit Usage (this bot session)*');
            lines.push(formatUsageRow('RPM', usage.rpm.used, usage.rpm.limit));
            lines.push(formatUsageRow('TPM (tokens)', usage.tpm.used, usage.tpm.limit));
            lines.push(formatUsageRow('RPD', usage.rpd.used, usage.rpd.limit));
            if (usage.rpd.resetsAtMs) lines.push(formatResetMs(usage.rpd.resetsAtMs));
            lines.push('│   _Note: no server-side balance API; limits are per-project. Check AI Studio / build.nvidia.com_');
          }
          // ---- Providers WITH a real-time balance/quota API ----
          else if (provider === 'openrouter') {
            const info = await fetchOpenRouterInfo(entry.key);
            const remaining = info.limitRemainingUsd != null ? info.limitRemainingUsd : (info.limitUsd != null ? info.limitUsd - info.usageAllTime : null);
            lines.push('│   💰 *Account / Key Balance*');
            if (info.limitUsd != null) {
              lines.push('│   Spending Cap: ' + formatMoney(info.limitUsd));
              lines.push('│   Remaining Cap: ' + formatMoney(remaining));
              lines.push('│   Cap Resets: ' + (info.limitReset || 'N/A'));
            } else {
              lines.push('│   Spending Cap: Unlimited');
            }
            lines.push('│   All-Time Usage: ' + formatMoney(info.usageAllTime));
            lines.push('│   Daily Usage: ' + formatMoney(info.usageDaily));
            lines.push('│   Weekly Usage: ' + formatMoney(info.usageWeekly));
            lines.push('│   Monthly Usage: ' + formatMoney(info.usageMonthly));
            lines.push('│   Free Tier: ' + (info.isFreeTier ? 'Yes' : 'No'));

            // Also show local throughput
            lines.push('│');
            lines.push('│   ⚡ *Local Throughput (this bot session)*');
            lines.push(formatUsageRow('RPM', usage.rpm.used, usage.rpm.limit));
            lines.push(formatUsageRow('TPM (tokens)', usage.tpm.used, usage.tpm.limit));
            lines.push(formatUsageRow('RPD', usage.rpd.used, usage.rpd.limit));
            if (usage.rpd.resetsAtMs) lines.push(formatResetMs(usage.rpd.resetsAtMs));
          }
          else if (provider === 'zai') {
            const credits = await fetchZaiCredits(entry.key);
            lines.push('│   💰 *Credit Balance*');
            lines.push('│   Total Grants: ' + formatNumber(credits.totalCredits));
            lines.push('│   Remaining: ' + formatNumber(credits.balance));
            lines.push('│   Currency: ' + credits.currency);

            // Also show local throughput
            lines.push('│');
            lines.push('│   ⚡ *Local Throughput (this bot session)*');
            lines.push(formatUsageRow('RPM', usage.rpm.used, usage.rpm.limit));
            lines.push(formatUsageRow('TPM (tokens)', usage.tpm.used, usage.tpm.limit));
            lines.push(formatUsageRow('RPD', usage.rpd.used, usage.rpd.limit));
            if (usage.rpd.resetsAtMs) lines.push(formatResetMs(usage.rpd.resetsAtMs));
          }
        } catch (err) {
          const msgStr = String(err.message || err);
          if (msgStr.includes('401') || msgStr.includes('403') || msgStr.includes('invalid')) {
            lines.push('│   Balance: ❌ Invalid key');
          } else if (msgStr.includes('429') || msgStr.includes('rate limit')) {
            lines.push('│   Balance: ⏳ Rate limited - try again later');
          } else if (msgStr.includes('404') || msgStr.includes('not found')) {
            lines.push('│   Balance: ⚠️ Balance endpoint not available');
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
      lines.push('│ • Gemini & NVIDIA NIM: no server balance API; usage tracked locally this session');
      lines.push('│ • OpenRouter: /api/v1/key shows per-key spending caps & usage (works with normal API key)');
      lines.push('│ • Z.AI: /credit_grants shows remaining credits from grants');
      lines.push('│ • Override limits: GEMINI_RPM_LIMIT, NVIDIA_RPM_LIMIT, OPENROUTER_RPM_LIMIT, ZAI_RPM_LIMIT (etc.)');
      lines.push('╰───────────────────────────────');

      return extra.reply(lines.join('\n'));

    } catch (error) {
      console.error('[credit] Error:', error);
      return extra.reply('❌ Failed to check AI credits: ' + (error.message || 'Unknown error'));
    }
  }
};