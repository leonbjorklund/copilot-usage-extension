import { mkdir, mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, expect, it, vi } from 'vitest';

import { readCodexPrices } from '../src/codex';
import { emptyTally, loadTally, saveTally, topModels } from '../src/models';
import { statusText, type LogState } from '../src/quota';
import { scanSessions, withClaudeUsage } from '../src/sessions';

const now = new Date(2026, 8, 23, 16).getTime();
const month = new Date(2026, 8, 1).getTime();
const model = '@provider=vscode-proxy:astra';
const roots: string[] = [];
const databases: DatabaseSync[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const db of databases.splice(0)) db.close();
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'copilot-credits-'));
  roots.push(root);
  vi.stubEnv('COPILOT_HOME', root);
  const user = join(root, 'User');
  const storage = join(user, 'globalStorage');
  async function open(path: string, file: string) {
    await mkdir(path, { recursive: true });
    const db = new DatabaseSync(join(path, file));
    databases.push(db);
    return db;
  }
  const catalog = await open(storage, 'agent-host.db');
  catalog.exec('CREATE TABLE sessions_v2 (session_uri TEXT, provider TEXT, external INTEGER, start_time INTEGER, modified_time INTEGER)');
  async function session(provider: string, id: string, start = month, external = 0) {
    catalog.prepare('INSERT INTO sessions_v2 VALUES (?, ?, ?, ?, ?)').run(provider + ':/' + id, provider, external, start, now);
    return turns(id);
  }
  async function turns(id: string) {
    const db = await open(join(root, 'agentSessionData', id), 'session.db');
    db.exec('CREATE TABLE turn_usage (turn_id TEXT PRIMARY KEY, usage TEXT)');
    return (turn: string, data: unknown) =>
      db.prepare('INSERT OR REPLACE INTO turn_usage VALUES (?, ?)').run(turn, JSON.stringify(data));
  }
  const state = await open(storage, 'state.vscdb');
  state.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT)');
  function setRates(inputCost: number, cacheCost?: number) {
    const metadata = { id: model, vendor: 'agent-host-codex', outputCost: 5000, inputCost, cacheCost, longContextInputCost: 3000 };
    state.prepare('INSERT OR REPLACE INTO ItemTable VALUES (?, ?)').run('chat.cachedLanguageModels.v2', JSON.stringify([
      { metadata }, { metadata: { ...metadata, id: '@provider=openai:astra' } },
      { metadata: { ...metadata, vendor: 'other', inputCost: 0 } },
      { metadata: { ...metadata, id: model + '-invalid', outputCost: '4000' } },
    ]));
  }
  async function receipts() {
    const db = await open(root, 'session-store.db');
    db.exec('CREATE TABLE assistant_usage_events (session_id TEXT, event_id TEXT, created_at TEXT)');
    return (id: string, event: string, at: number) =>
      db.prepare('INSERT INTO assistant_usage_events VALUES (?, ?, ?)').run(id, event, new Date(at).toISOString());
  }
  return { user, session, setRates, receipts, catalog, turns };
}

const tokens = (inputTokens: number, cachedTokens = 0) =>
  ({ _meta: { turnTokenTotals: [{ model, inputTokens, cachedTokens, outputTokens: 0 }] } });
const usage = (credits: number) => ({ model: 'claude-opus-5-5', _meta: { copilotUsage: { totalNanoAiu: credits * 1e9 } } });
const base = { at: now - 1000, quota: 1000, percentRemaining: 10, unlimited: false };
const records = { leon: [base] };
function logins(): LogState {
  return {
    windows: new Map([['window1', { size: 1, login: 'leon' }]]),
    logins: [{ at: now - 2000, login: 'leon' }],
    turnStarts: new Map([['old', now - 1500], ['recent', now - 500]]),
  };
}

const resetDate = '2026-10-01T00:00:00Z';
const snapshot = (eventId: string, remainingPercentage: number, sdkSessionId = 'sdk') =>
  ({ _meta: {
    'vscode.modelCall': { sdkSessionId, eventId },
    quotaSnapshots: { premium_interactions: {
      entitlementRequests: 90000, isUnlimitedEntitlement: false, remainingPercentage, resetDate, overage: 12,
    } },
  } });

it('dates regular Copilot balances by the billed SDK call and retries a late receipt', async () => {
  const { user, session, receipts } = await fixture();
  const bill = await receipts();
  const write = await session('copilotcli', 'host');
  write('one', snapshot('first', 3.8));
  write('two', snapshot('last', 0));
  write('invalid', snapshot('first', -1));
  (await session('copilotcli', 'external', month, 1))('other', snapshot('first', 1));
  bill('host', 'first', now - 900);
  bill('sdk', 'first', now - 600);
  bill('other', 'last', now - 200);
  const tally = emptyTally(now);
  const read = new Map<string, number>();
  const scan = () => scanSessions(user, tally, now, logins(), read);
  const first = { at: now - 600, quota: 90000, unlimited: false, percentRemaining: 3.8, resetDate };
  expect(await scan()).toEqual({ changed: false, readings: [first] });
  bill('sdk', 'last', now - 100);
  expect((await scan()).readings).toContainEqual({ ...first, at: now - 100, percentRemaining: 0, additionalUsageUsed: 12 });
  expect(topModels(tally)).toEqual([]);
});

it('reads the original Copilot chat and its linked chats, skipping deleted chats', async () => {
  const { user, session, receipts, catalog, turns } = await fixture();
  const bill = await receipts();
  const original = await session('copilotcli', 'host');
  const owner = 'copilotcli:/host';
  const encoded = Buffer.from(owner).toString('base64url');
  catalog.exec('CREATE TABLE chats_v2 (owner_session_uri TEXT, storage_resource TEXT, tombstoned INTEGER)');
  const link = catalog.prepare('INSERT INTO chats_v2 VALUES (?, ?, ?)');
  link.run(owner, owner, 0);
  link.run(owner, 'ahp-chat://fork/' + encoded, 0);
  link.run(owner, 'ahp-chat://deleted/' + encoded, 1);
  original('one', snapshot('call', 1.4, 'first'));
  (await turns('fork-' + encoded))('two', snapshot('call', 0.2, 'second'));
  (await turns('deleted-' + encoded))('three', snapshot('call', 0, 'deleted'));
  bill('first', 'call', now - 600);
  bill('second', 'call', now - 200);
  bill('deleted', 'call', now - 100);
  const { readings } = await scanSessions(user, emptyTally(now), now, logins());
  expect(readings.map(r => r.percentRemaining).sort()).toEqual([0.2, 1.4]);
});

it('updates a Claude turn in place and adds only new charges to the displayed balance', async () => {
  const { user, session } = await fixture();
  const write = await session('claude', 'a');
  write('old', usage(45));
  write('recent', usage(10));
  write('unknown', usage(5));
  write('invalid', usage(-10));
  const logs = logins();
  const tally = emptyTally(now);
  await scanSessions(user, tally, now, logs);
  expect(statusText(withClaudeUsage(records, logs, tally, now), now)).toBe('1% | 91%');
  write('recent', usage(30));
  await scanSessions(user, tally, now, logs);
  const restored = loadTally(JSON.parse(JSON.stringify(saveTally(tally))), now);
  expect((await scanSessions(user, restored, now, logs)).changed).toBe(false);
  expect(topModels(restored)).toEqual([{ model: 'claude-opus-5.5', chats: 1, perChat: 80, share: 100 }]);
  expect(statusText(withClaudeUsage(records, logs, restored, now), now)).toBe('3% | 93%');
});

it('keeps only attributable Claude turns and stops at account changes and quota resets', () => {
  const tally = emptyTally(now);
  tally.turns.set('claude:/a', new Map([['recent', { costs: { opus: 150e9 } }]]));
  const logs = logins();
  expect(statusText(withClaudeUsage(records, logs, tally, now), now)).toBe('15% | 105%');
  const gap = { leon: [{ ...base, at: now - 3 * 86400000 }] };
  expect(statusText(withClaudeUsage(gap, logs, tally, now), now)).toBe('15% | 105%');
  const expired = { leon: [{ ...base, resetDate: new Date(now).toISOString() }] };
  expect(withClaudeUsage(expired, logs, tally, now)).toBe(expired);
  logs.windows.set('window2', { size: 2, login: 'other' });
  expect(withClaudeUsage(records, logs, tally, now)).toBe(records);
  logs.windows.delete('window2');
  logs.logins.push({ at: now - 450, login: 'other' }, { at: now - 100, login: 'leon' });
  expect(withClaudeUsage(records, logs, tally, now)).toBe(records);
});

it('uses standard Copilot rates for Codex and preserves the estimate when prices change', async () => {
  const { user, session, setRates } = await fixture();
  const write = await session('codex', 'a');
  const tally = emptyTally(now);
  write('recent', tokens(1000));
  expect((await scanSessions(user, tally, now)).changed).toBe(false);
  setRates(1000);
  expect(await readCodexPrices(user)).toEqual(new Map([[model, { inputCost: 1000, outputCost: 5000 }]]));
  await scanSessions(user, tally, now);
  write('recent', tokens(2_000_000));
  await scanSessions(user, tally, now);
  const restored = loadTally(saveTally(tally), now);
  setRates(2000);
  expect((await scanSessions(user, restored, now)).changed).toBe(false);
  expect(topModels(restored)).toEqual([{ model: 'astra', chats: 1, perChat: 2000, share: 100 }]);
  expect(withClaudeUsage(records, logins(), restored, now)).toBe(records);
});

it('excludes external sessions and prior months while tracking new turns in resumed chats', async () => {
  const { user, session } = await fixture();
  const write = await session('claude', 'a', month - 1000);
  write('old', usage(60));
  write('undated', usage(70));
  write('current', usage(20));
  (await session('claude', 'b', month, 1))('other', usage(30));
  (await session('copilotcli', 'c'))('another', usage(40));
  const tally = emptyTally(now);
  const starts = new Map([['old', month - 500], ['current', month + 100]]);
  await scanSessions(user, tally, now, { ...logins(), turnStarts: starts });
  const restored = loadTally(JSON.parse(JSON.stringify(saveTally(tally))), now);
  write('new', usage(10));
  await scanSessions(user, restored, now);
  expect(topModels(restored)).toEqual([{ model: 'claude-opus-5.5', chats: 1, perChat: 30, share: 100 }]);
});

it('retries a missing cache price without waiting for another turn', async () => {
  const { user, session, setRates } = await fixture();
  const write = await session('codex', 'a');
  write('recent', tokens(1000, 500));
  const tally = emptyTally(now);
  const read = new Map<string, number>();
  const file = join(user, '..', 'agentSessionData', 'a', 'session.db');
  await utimes(file, new Date(now), new Date(now));
  const later = now + 60_000;
  setRates(1000);
  expect((await scanSessions(user, tally, later, undefined, read)).changed).toBe(false);
  setRates(1000, 200);
  expect((await scanSessions(user, tally, later, undefined, read)).changed).toBe(true);
  expect(topModels(tally)[0].perChat).toBe(0.6);
});
