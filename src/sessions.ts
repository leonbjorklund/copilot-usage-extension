import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

import { codexTurn, readCodexPrices, type CodexPrices } from './codex';
import { sessionStorePath, type Tally, type Turn } from './models';
import { activeLogin, currentAccount, toReading, type LogState, type Reading, type Records } from './quota';
import { readDatabase } from './sqlite';

/** VS Code names a chat database folder after the URI authority and path, joined by a dash. */
function chatFolder(resource: string): string | undefined {
  const chat = /^ahp-chat:\/\/([\w-]+)\/([\w-]+)$/.exec(resource);
  return chat ? `${chat[1]}-${chat[2]}` : /^copilotcli:\/([\w-]+)$/.exec(resource)?.[1];
}

/** A regular Copilot turn keeps its last quota snapshot. Only the matching SDK call dates it. */
function readBalances(db: DatabaseSync, callTime: StatementSync, readings: Reading[]): void {
  for (const { usage } of db.prepare('SELECT usage FROM turn_usage').iterate()) {
    if (typeof usage !== 'string') continue;
    let meta;
    try { meta = JSON.parse(usage)?._meta; } catch { continue; }
    const call = meta?.['vscode.modelCall'];
    const snapshots = meta?.quotaSnapshots;
    const balance = snapshots?.premium_models ?? snapshots?.premium_interactions;
    if (!balance || typeof call?.sdkSessionId !== 'string' || typeof call.eventId !== 'string') continue;
    const time = callTime.get(call.sdkSessionId, call.eventId)?.created_at;
    if (typeof time !== 'string') continue;
    const reading = toReading(Date.parse(time), {
      quota: balance.entitlementRequests, percentRemaining: balance.remainingPercentage,
      unlimited: balance.isUnlimitedEntitlement, additionalUsageUsed: balance.overage, resetDate: balance.resetDate,
    });
    if (reading) readings.push(reading);
  }
}

/** Claude reports a cumulative cost, including calls made earlier in this turn. */
function claudeTurn(usage: { model?: unknown; _meta?: { copilotUsage?: { totalNanoAiu?: number } } }, previous?: Turn): Turn | undefined {
  const nano = usage?._meta?.copilotUsage?.totalNanoAiu;
  const model = usage?.model;
  if (typeof model !== 'string' || !model || !nano || !Number.isSafeInteger(nano) || nano <= 0) return;
  // Claude's SDK uses a dash for the minor version where Copilot uses a dot.
  const id = model.replace(/^(claude-\w+-\d+)-(\d+)$/, '$1.$2');
  if (previous?.costs[id] !== nano) return { costs: { [id]: nano } };
}

function readTurns(db: DatabaseSync, turns: Map<string, Turn>, prices: CodexPrices | undefined,
  month: number, baseline: boolean, starts?: Map<string, number>) {
  let changed = false;
  let missingPrice = false;
  for (const { turn_id: id, usage } of db.prepare('SELECT turn_id, usage FROM turn_usage').iterate()) {
    if (typeof id !== 'string' || typeof usage !== 'string') continue;
    const at = starts?.get(id);
    const previous = turns.get(id);
    // In a resumed chat, remember undated turns already present on the first scan of the month.
    if (at === undefined ? baseline : at < month) {
      if (!previous) {
        turns.set(id, { costs: {} });
        changed = true;
      }
      continue;
    }
    if (at === undefined && previous && !Object.keys(previous.costs).length) continue;
    let data;
    try { data = JSON.parse(usage); } catch { continue; }
    const turn = prices ? codexTurn(data, prices, previous) : claudeTurn(data, previous);
    if (turn === 'unpriced') missingPrice = true;
    else if (turn) {
      turns.set(id, turn);
      changed = true;
    }
  }
  return { changed, missingPrice };
}

/**
 * VS Code rewrites a turn as it progresses. Replace its cost, retaining other turns when a chat
 * disappears. Only read sessions created by the agent host, not discovered standalone CLI chats.
 */
export async function scanSessions(user: string, tally: Tally, now: number,
  logs?: LogState, read = new Map<string, number>()): Promise<{ changed: boolean; readings: Reading[] }> {
  const date = new Date(now);
  const month = new Date(date.getFullYear(), date.getMonth(), 1).getTime();
  const active = logs && activeLogin(logs);
  const readings: Reading[] = [];
  let store: DatabaseSync | undefined;
  let changed = false;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const sessions = await readDatabase(join(user, 'globalStorage', 'agent-host.db'), catalog => {
      const rows = catalog.prepare(`SELECT session_uri, start_time, modified_time FROM sessions_v2
        WHERE external = 0 AND ((provider IN ('claude','codex') AND modified_time >= ?)
          OR (provider = 'copilotcli' AND modified_time >= ?))`).all(month, active?.since ?? null);
      // Newer VS Code versions store additional chats and forks in separate databases.
      if (!active || !catalog.prepare("SELECT 1 FROM sqlite_master WHERE name = 'chats_v2'").get()) return rows;
      const chats = catalog.prepare(`SELECT DISTINCT storage_resource FROM chats_v2
        WHERE owner_session_uri = ? AND tombstoned = 0 AND storage_resource <> owner_session_uri`);
      return rows.flatMap(row => {
        const uri = row.session_uri;
        if (typeof uri !== 'string' || !uri.startsWith('copilotcli:/')) return [row];
        return [row, ...chats.all(uri).map(chat => ({ ...row, ...chat }))];
      });
    });
    let prices: CodexPrices | undefined;
    let callTime: StatementSync;
    for (const { session_uri: uri, start_time: start, modified_time: modified, storage_resource: chat } of sessions) {
      if (typeof uri !== 'string' || typeof start !== 'number' || start > now) continue;
      const match = /^(claude|codex|copilotcli):\/([\w-]+)$/.exec(uri);
      if (!match) continue;
      const [, provider, id] = match;
      const folder = typeof chat === 'string' ? chatFolder(chat) : id;
      if (!folder) continue;
      const file = join(user, '..', 'agentSessionData', folder, 'session.db');
      try {
        // A receipt can arrive after the turn was written, even if the file timestamp is unchanged.
        if (provider === 'copilotcli') {
          store ??= new DatabaseSync(sessionStorePath(), { readOnly: true });
          callTime ??= store.prepare('SELECT created_at FROM assistant_usage_events WHERE session_id = ? AND event_id = ?');
          await readDatabase(file, db => readBalances(db, callTime, readings));
          continue;
        }
        // A running chat can write usage to the SQLite journal before updating the catalog.
        const [main, wal] = await Promise.all([stat(file), stat(file + '-wal').catch(() => undefined)]);
        const stamp = Math.max(Number(modified), main.mtimeMs, wal?.mtimeMs ?? 0);
        if (stamp < now - 2000 && read.get(file) === stamp) continue;
        const rates = provider === 'codex' ? (prices ??= await readCodexPrices(user)) : undefined;
        const turns = tally.turns.get(uri) ?? new Map<string, Turn>();
        const baseline = start < month && !tally.turns.has(uri);
        const result = await readDatabase(file, db => readTurns(db, turns, rates, month, baseline, logs?.turnStarts));
        if (turns.size || baseline) tally.turns.set(uri, turns);
        if (result.changed || baseline) changed = true;
        if (!result.missingPrice) read.set(file, stamp);
      } catch {
        // A missing or busy chat must not prevent the next one from updating.
      }
    }
  } catch {
    // Older versions have no agent catalog. Retry on the next scan.
  } finally {
    store?.close();
  }
  return { changed, readings };
}

/**
 * Only displayed numbers include unconfirmed Claude usage. A new balance automatically retires
 * older turns. Leave a turn spanning that reading to the next balance, as it may be partly billed.
 */
export function withClaudeUsage(records: Records, logs: LogState, tally: Tally, now: number): Records {
  const active = activeLogin(logs);
  if (!active || !logs.turnStarts?.size || currentAccount(records) !== active.login) return records;
  const { login, since } = active;
  const readings = records[login];
  const base = readings.at(-1)!;
  if (base.unlimited || base.quota <= 0 || (base.resetDate && now >= Date.parse(base.resetDate))) return records;

  const days = new Map<number, { at: number; nano: number }>();
  for (const [uri, turns] of tally.turns) {
    if (!uri.startsWith('claude:')) continue;
    for (const [turn, { costs }] of turns) {
      const at = logs.turnStarts.get(turn);
      if (at === undefined || at <= Math.max(base.at, since) || at > now) continue;
      const day = new Date(at).setHours(0, 0, 0, 0);
      const total = days.get(day) ?? { at, nano: 0 };
      for (const nano of Object.values(costs)) total.nano += nano;
      total.at = Math.max(total.at, at);
      if (total.nano > 0) days.set(day, total);
    }
  }
  if (!days.size) return records;
  const display: Reading[] = [...readings];
  let left = base.quota * base.percentRemaining / 100 - (base.additionalUsageUsed ?? 0);
  for (const [day, { at, nano }] of [...days].sort(([a], [b]) => a - b)) {
    // After a gap, establish the day's opening balance before counting its known spend.
    const last = display.at(-1)!;
    if (last.at < day) display.push({ ...last, at: day });
    left -= nano / 1e9;
    display.push({ ...base, at, percentRemaining: Math.max(0, left / base.quota * 100),
      additionalUsageUsed: Math.max(0, -left) });
  }
  return { ...records, [login]: display };
}
