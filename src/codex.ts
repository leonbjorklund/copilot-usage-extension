import { join } from 'node:path';

import type { Turn } from './models';

const PROXY = '@provider=vscode-proxy:';

interface Price { inputCost: number; cacheCost?: number; outputCost: number }
export type CodexPrices = Map<string, Price>;

function rate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** VS Code caches rates in credits per million tokens. Exclude Codex models billed outside Copilot. */
export async function readCodexPrices(user: string): Promise<CodexPrices> {
  const prices: CodexPrices = new Map();
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(user, 'globalStorage', 'state.vscdb'), { readOnly: true });
    try {
      const row = db.prepare('SELECT value FROM ItemTable WHERE key = ?').get('chat.cachedLanguageModels.v2');
      if (typeof row?.value !== 'string') return prices;
      const models = JSON.parse(row.value);
      if (!Array.isArray(models)) return prices;
      for (const model of models) {
        const { vendor, id, inputCost, cacheCost, outputCost } = model?.metadata ?? {};
        if (vendor !== 'agent-host-codex' || typeof id !== 'string' || !id.startsWith(PROXY) ||
          !rate(inputCost) || !rate(outputCost)) continue;
        prices.set(id, { inputCost, cacheCost: rate(cacheCost) ? cacheCost : undefined, outputCost });
      }
    } finally {
      db.close();
    }
  } catch {
    // VS Code may not have populated the cache yet, or the database may be busy.
  }
  return prices;
}

/**
 * Top-level counts describe just the last request. Price the whole turn at standard rates,
 * since the totals do not identify individual long-context requests. Retry absent prices later.
 */
export function codexTurn(usage: unknown, prices: CodexPrices, previous?: Turn): Turn | 'unpriced' | undefined {
  const meta = (usage as { _meta?: { directTurnTokenTotals?: unknown; turnTokenTotals?: unknown } })?._meta;
  const totals = meta?.directTurnTokenTotals ?? meta?.turnTokenTotals;
  if (!Array.isArray(totals)) return;
  const tokens = JSON.stringify(totals);
  if (tokens === previous?.tokens) return;

  const costs = new Map<string, number>();
  for (const entry of totals) {
    const { model, inputTokens, cachedTokens = 0, outputTokens } = entry ?? {};
    if (typeof model !== 'string' || !model.startsWith(PROXY) ||
      !Number.isSafeInteger(inputTokens) || inputTokens < 0 ||
      !Number.isSafeInteger(cachedTokens) || cachedTokens < 0 || cachedTokens > inputTokens ||
      !Number.isSafeInteger(outputTokens) || outputTokens < 0) continue;
    const price = prices.get(model);
    if (!price || (cachedTokens && price.cacheCost === undefined)) return 'unpriced';
    const nano = Math.round(((inputTokens - cachedTokens) * price.inputCost +
      cachedTokens * (price.cacheCost ?? 0) + outputTokens * price.outputCost) * 1000);
    const id = model.slice(PROXY.length);
    if (id && nano > 0 && Number.isSafeInteger(nano)) costs.set(id, (costs.get(id) ?? 0) + nano);
  }
  if (costs.size) return { costs: Object.fromEntries(costs), tokens };
}
