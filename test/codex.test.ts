import { expect, it } from 'vitest';

import { codexTurn } from '../src/codex';

const model = '@provider=vscode-proxy:gpt-6-astra';
const prices = new Map([[model, { inputCost: 800, cacheCost: 40, outputCost: 4000 }]]);
const turn = { model, inputTokens: 1000, cachedTokens: 800, outputTokens: 50 };

it('prices direct totals once and discounts cached inputs', () => {
  const usage = { ...turn, _meta: { directTurnTokenTotals: [turn], turnTokenTotals: [turn, turn] } };
  expect(codexTurn(usage, prices)).toMatchObject({ costs: { 'gpt-6-astra': 392_000_000 } });
});

it('ignores malformed counts, non-Copilot models and last-request counts alone', () => {
  const turnTokenTotals = [
    null, { ...turn, model: '@provider=openai:astra' }, { ...turn, cachedTokens: 1100 },
    { ...turn, outputTokens: -1 }, { ...turn, inputTokens: '1000' }, { ...turn, cachedTokens: 1.5 },
  ];
  expect(codexTurn({ _meta: { turnTokenTotals } }, prices)).toBeUndefined();
  expect(codexTurn(turn, prices)).toBeUndefined();
});
