import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import { readLines } from './quota';

interface AgentSession {
  chat: string;
  calls: Map<string, { model: string; nano: number }>;
  /** Billed credits per model in addition to those already counted from this chat's log. */
  billed: Map<string, number>;
}

interface Charge { model: string; nano: number; event: string | null }

export interface Turn {
  /** Nano credits by model. Empty for undated turns already present in an older chat. */
  costs: Record<string, number>;
  /** Saved Codex token counts keep a later rate change from repricing an unchanged turn. */
  tokens?: string;
}

/** This local month's model use across every account. */
export interface Tally {
  /** The local month, like `2026-09`. */
  month: string;
  /** When the last scan that changed the tally started, having read every log; older files hold nothing new. */
  readAt: number;
  /** Per model: its credits in billionths, and the chats that spent them. */
  models: Map<string, { nano: number; chats: Set<string> }>;
  /** Per chat: a key for each request counted, so reading the chat again adds nothing. */
  seen: Map<string, Set<string>>;
  /** Monthly SDK totals and the logged estimates they can replace, retained after chat deletion. */
  agents: Map<string, AgentSession>;
  /** VS Code session URI -> turn ID -> nano credits by model. A turn is updated in place. */
  turns: Map<string, Map<string, Turn>>;
}

// Large enough for most lines; a longer line doubles the read until it fits.
const CHUNK = 8 * 1024 * 1024;
// Earlier versions saved the first 12 hex digits of billed event IDs, including the UUID separator.
const AGENT_KEY = /^[\da-f]{8}-[\da-f]{4}$/i;

function monthOf(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

export function emptyTally(now: number): Tally {
  return { month: monthOf(now), readAt: 0, models: new Map(), seen: new Map(), agents: new Map(), turns: new Map() };
}

/**
 * Counts one debug-log line when it is a request of this month with a cost. A chat is its
 * `debug-logs/<chat>/` folder, whose every file counts. Returns whether the tally changed.
 */
export function addRequest(tally: Tally, chat: string, line: string): boolean {
  let entry: unknown;
  try {
    entry = JSON.parse(line);
  } catch {
    // A line cut by Copilot's trimming is not a request.
    return false;
  }
  const { type, ts, spanId, attrs } = (entry ?? {}) as { [key: string]: unknown };
  const { model, copilotUsageNanoAiu: nano } = (attrs ?? {}) as { [key: string]: unknown };
  if (type !== 'llm_request' || typeof ts !== 'number' || typeof spanId !== 'string' || typeof model !== 'string' ||
    typeof nano !== 'number') return false;
  // Every window numbers its spans from 1, so the start time tells requests of one chat apart.
  return count(tally, chat, ts, `${ts.toString(36)}.${spanId.replace(/^0+/, '')}`, model, nano);
}

/**
 * Counts the model calls of one VS Code agent session's usage log. Each line holds its turn's
 * running total, left out while it is 0, so a call costs the rise since the line before, or the
 * whole total when it drops, which marks a new turn. The log marks no turns, so a new turn whose
 * first call costs more than the whole turn before reads as a rise and counts short. Another window
 * can log the same call again. Returns whether the tally changed.
 */
function addAgentCalls(tally: Tally, chat: string, text: string): boolean {
  let changed = false;
  let turn = 0;
  const calls = new Set<string>();
  for (const line of text.split('\n')) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      // The line VS Code is still writing.
      continue;
    }
    const { kind, model, ts, eventId, sdkSessionId, totalNanoAiu } = (entry ?? {}) as { [key: string]: unknown };
    if (kind !== 'modelCall' || typeof model !== 'string' || typeof ts !== 'string' || typeof eventId !== 'string' ||
      calls.has(eventId)) continue;
    calls.add(eventId);
    const total = typeof totalNanoAiu === 'number' ? totalNanoAiu : 0;
    const nano = total >= turn ? total - turn : total;
    const at = Date.parse(ts);
    const added = count(tally, chat, at, eventId.slice(0, 13), model, nano);
    if (added) changed = true;
    if (typeof sdkSessionId === 'string' && monthOf(at) === tally.month) {
      const session = tally.agents.get(sdkSessionId) ?? { chat, calls: new Map(), billed: new Map() };
      if (!tally.agents.has(sdkSessionId) || session.chat !== chat) changed = true;
      session.chat = chat;
      // Older versions saved the call key but not its cost. A trimmed log cannot recover that cost.
      if (added) session.calls.set(eventId, { model, nano });
      tally.agents.set(sdkSessionId, session);
    }
    turn = total;
  }
  return changed;
}

/** Counts a request of this month with a cost once per chat and key. Returns whether the tally changed. */
function count(tally: Tally, chat: string, at: number, key: string, model: string, nano: number): boolean {
  if (monthOf(at) !== tally.month || !model || !(nano > 0 && Number.isFinite(nano))) return false;
  const seen = tally.seen.get(chat) ?? new Set();
  if (seen.has(key)) return false;
  tally.seen.set(chat, seen.add(key));
  const use = tally.models.get(model) ?? { nano: 0, chats: new Set() };
  use.nano += nano;
  tally.models.set(model, use);
  use.chats.add(chat);
  return true;
}

/**
 * Reads what Copilot's debug logs gained since the last scan into the tally, starting a new tally
 * in a new month. Copilot keeps them per folder under `workspaceStorage`, and under `globalStorage`,
 * the default profile's in every profile, for windows without a folder; VS Code keeps its agent
 * sessions' usage logs in `agentHostUsage`. `user` is VS Code's `User` folder, and `read` holds the
 * bytes read of each debug log and the modification time of each usage log read. Resolves to
 * whether the tally changed.
 */
export async function scanDebugLogs(user: string, tally: Tally, read: Map<string, number>, now: number): Promise<boolean> {
  let changed = false;
  if (tally.month !== monthOf(now)) {
    Object.assign(tally, emptyTally(now));
    // A scan that started before midnight read past lines of this month without counting them.
    read.clear();
    changed = true;
  }
  let complete = true;
  // A missing folder holds nothing; one that cannot be listed leaves the scan incomplete.
  const list = (folder: string) => readdir(folder).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') complete = false;
    return [];
  });
  const monthStart = new Date(new Date(now).getFullYear(), new Date(now).getMonth(), 1).getTime();
  // File times can trail the clock by a moment.
  const since = Math.max(tally.readAt, monthStart) - 2000;
  const workspaceStorage = join(user, 'workspaceStorage');
  const roots = [join(user, 'globalStorage', 'github.copilot-chat', 'debug-logs'),
    ...(await list(workspaceStorage)).map((id) => join(workspaceStorage, id, 'GitHub.copilot-chat', 'debug-logs'))];
  for (const root of roots) {
    for (const chat of await list(root)) {
      for (const name of await list(join(root, chat))) {
        if (!name.endsWith('.jsonl')) continue;
        const file = join(root, chat, name);
        try {
          const { size, mtimeMs } = await stat(file);
          // A file untouched since the last full scan was read then; one that shrank was trimmed.
          let offset = read.get(file) ?? (mtimeMs < since ? size : 0);
          if (size < offset) offset = 0;
          let span = CHUNK;
          while (offset < size) {
            const { text, end } = await readLines(file, offset, Math.min(size, offset + span));
            if (end === offset) {
              // A line longer than the read, or one Copilot is still writing.
              if (offset + span >= size) break;
              span *= 2;
              continue;
            }
            for (const line of text.split('\n')) {
              if (addRequest(tally, chat, line)) changed = true;
            }
            offset = end;
            span = CHUNK;
          }
          read.set(file, offset);
        } catch {
          // The next scan tries again.
          complete = false;
        }
      }
    }
  }
  // VS Code rewrites an agent session's usage log to its newest lines now and then, so a changed log is read whole.
  const usage = join(user, 'agentHostUsage');
  for (const name of await list(usage)) {
    if (!name.endsWith('.jsonl')) continue;
    const file = join(usage, name);
    try {
      const { mtimeMs } = await stat(file);
      // Rebuild the link between this month's VS Code and SDK session IDs after a restart.
      if (read.has(file) ? read.get(file) === mtimeMs : mtimeMs < monthStart - 2000) continue;
      if (addAgentCalls(tally, basename(name, '.jsonl'), await readFile(file, 'utf8'))) changed = true;
      read.set(file, mtimeMs);
    } catch {
      // The next scan tries again.
      complete = false;
    }
  }
  if (changed && complete) tally.readAt = now;
  return changed;
}

/** The part of this session's bill still missing from its VS Code log tally. */
function additionalCredits(tally: Tally, session: AgentSession, charges: Charge[]): Map<string, number> {
  const billed = new Map<string, number>();
  const unidentified = new Map<string, number>();
  const unmatched = new Map(session.calls);
  const seen = tally.seen.get(session.chat);
  for (const { event, model, nano } of charges) {
    if (event === null) {
      unidentified.set(model, nano);
      continue;
    }
    const estimate = unmatched.get(event);
    if (estimate) {
      billed.set(estimate.model, (billed.get(estimate.model) ?? 0) - estimate.nano);
      unmatched.delete(event);
    } else if (seen?.has(event.slice(0, 13))) {
      // The old extension already counted this call and only saved its ID.
      continue;
    }
    billed.set(model, (billed.get(model) ?? 0) + nano);
  }
  if (unidentified.size) {
    const estimatedKeys = new Set([...session.calls.keys()].map(id => id.slice(0, 13)));
    const oldCostsMissing = seen && [...seen].some(key => AGENT_KEY.test(key) && !estimatedKeys.has(key));
    for (const { model, nano } of unmatched.values()) {
      if (unidentified.has(model)) unidentified.set(model, unidentified.get(model)! - nano);
    }
    for (const [model, nano] of unidentified) {
      // With no event IDs in the store, keep the old estimate when its individual costs are unknown.
      if (oldCostsMissing && tally.models.get(model)?.chats.has(session.chat)) continue;
      billed.set(model, (billed.get(model) ?? 0) + Math.max(0, nano));
    }
  }
  return billed;
}

/** Read the harness's billed calls, including subagents and compaction. Keep the totals if VS Code deletes a chat. */
export async function scanHarness(user: string, tally: Tally, now: number): Promise<boolean> {
  try {
    const sessions = await readdir(join(user, '..', 'agentSessionData'));
    if (!sessions.length) return false;
    const { DatabaseSync } = await import('node:sqlite');
    const home = process.env.COPILOT_HOME || join(homedir(), '.copilot');
    const db = new DatabaseSync(join(home, 'session-store.db'), { readOnly: true });
    try {
      const date = new Date(now);
      const start = new Date(date.getFullYear(), date.getMonth(), 1);
      // A 0.1.3 tally can outlive its log and only identifies calls by their shortened UUID.
      const oldChats = new Map<string, string>();
      const loggedSessions = [...tally.agents].filter(([, session]) => tally.seen.has(session.chat));
      const linked = new Set(loggedSessions.map(([, session]) => session.chat));
      for (const [chat, keys] of tally.seen) {
        if (!linked.has(chat)) {
          for (const key of keys) if (AGENT_KEY.test(key)) oldChats.set(key, chat);
        }
      }
      const hasEventId = db.prepare("SELECT 1 FROM pragma_table_info('assistant_usage_events') WHERE name = 'event_id'").get();
      const event = hasEventId ? 'event_id' : 'NULL';
      // SDK-only sessions need one subtotal per model. Keep receipt IDs when a log may overlap.
      const rows = db.prepare(`SELECT session_id, model, SUM(total_nano_aiu) AS nano,
          CASE WHEN ? OR session_id IN (SELECT value FROM json_each(?)) THEN ${event} END AS logged_event
        FROM assistant_usage_events WHERE session_id IN (SELECT value FROM json_each(?))
        AND created_at >= ? AND created_at <= ? AND total_nano_aiu > 0
        GROUP BY session_id, model, logged_event`)
        .all(Number(oldChats.size > 0), JSON.stringify(loggedSessions.map(([id]) => id)),
          JSON.stringify(sessions), start.toISOString(), date.toISOString());
      const charges = new Map<string, Charge[]>();
      for (const { session_id, logged_event, model, nano } of rows) {
        if (typeof session_id !== 'string' || typeof model !== 'string' || typeof nano !== 'number') continue;
        const list = charges.get(session_id) ?? [];
        list.push({ model, nano, event: typeof logged_event === 'string' ? logged_event : null });
        charges.set(session_id, list);
      }
      let changed = false;
      for (const [id, list] of charges) {
        let session = tally.agents.get(id);
        if (!session) {
          // A receipt can still identify a chat even after its old usage log was deleted.
          let chat = id;
          for (const { event } of list) {
            const previous = event && oldChats.get(event.slice(0, 13));
            if (previous && !linked.has(previous)) {
              chat = previous;
              break;
            }
          }
          session = { chat, calls: new Map(), billed: new Map() };
          tally.agents.set(id, session);
          linked.add(chat);
          changed = true;
        }
        const billed = additionalCredits(tally, session, list);
        if (billed.size !== session.billed.size || [...billed].some(([model, nano]) => session.billed.get(model) !== nano)) {
          changed = true;
          session.billed = billed;
        }
      }
      return changed;
    } finally {
      db.close();
    }
  } catch {
    // Older harnesses have no usage table. A busy store is tried again on the next scan.
    return false;
  }
}

/** The tally as saved: plain objects and arrays. */
export function saveTally(tally: Tally): unknown {
  return {
    month: tally.month,
    readAt: tally.readAt,
    models: Object.fromEntries([...tally.models].map(([model, use]) => [model, { nano: use.nano, chats: [...use.chats] }])),
    seen: Object.fromEntries([...tally.seen].map(([chat, keys]) => [chat, [...keys]])),
    turns: Object.fromEntries([...tally.turns].map(([uri, turns]) => [uri, Object.fromEntries(turns)])),
    agents: Object.fromEntries([...tally.agents].map(([id, log]) => [id,
      { chat: log.chat, calls: Object.fromEntries(log.calls), billed: Object.fromEntries(log.billed) }])),
  };
}

/** A saved tally of this month, with anything malformed dropped; a new one otherwise. */
export function loadTally(value: unknown, now: number): Tally {
  const tally = emptyTally(now);
  const saved = (value ?? {}) as { [key: string]: unknown };
  if (saved.month !== tally.month) return tally;
  if (typeof saved.readAt === 'number' && Number.isFinite(saved.readAt)) tally.readAt = saved.readAt;
  const entries = (value: unknown) => typeof value === 'object' && value !== null ? Object.entries(value) : [];
  const strings = (list: unknown) => Array.isArray(list) ? list.filter((item): item is string => typeof item === 'string') : [];
  for (const [model, use] of entries(saved.models)) {
    const { nano, chats } = (use ?? {}) as { [key: string]: unknown };
    // Every credit counted comes from a chat, so a model without one is malformed.
    const names = strings(chats);
    if (typeof nano === 'number' && nano > 0 && Number.isFinite(nano) && names.length) {
      tally.models.set(model, { nano, chats: new Set(names) });
    }
  }
  for (const [chat, keys] of entries(saved.seen)) tally.seen.set(chat, new Set(strings(keys)));
  for (const [uri, turns] of entries(saved.turns)) {
    if (!/^(claude|codex):\/[\w-]+$/.test(uri)) continue;
    const savedTurns = new Map<string, Turn>();
    for (const [id, turn] of entries(turns)) {
      if (!turn?.costs || typeof turn.costs !== 'object') continue;
      const costs = Object.fromEntries(entries(turn.costs).filter(([model, nano]) =>
        model && Number.isSafeInteger(nano) && nano > 0));
      savedTurns.set(id, { costs, ...(typeof turn.tokens === 'string' && { tokens: turn.tokens }) });
    }
    tally.turns.set(uri, savedTurns);
  }
  for (const [id, log] of entries(saved.agents)) {
    if (typeof log?.chat !== 'string') continue;
    const calls = new Map<string, { model: string; nano: number }>();
    for (const [event, estimate] of entries(log.calls)) {
      if (tally.models.has(estimate?.model) && typeof estimate.nano === 'number' && estimate.nano > 0 && Number.isFinite(estimate.nano)) {
        calls.set(event, { model: estimate.model, nano: estimate.nano });
      }
    }
    const billed = new Map<string, number>(entries(log.billed).filter(([, nano]) => Number.isFinite(nano)));
    tally.agents.set(id, { chat: log.chat, calls, billed });
  }
  return tally;
}

/** A model's chats, its credits per chat and its share of all credits counted this month. */
export interface ModelUse { model: string; chats: number; perChat: number; share: number }

/** The top 5 models by credits; none before any request. */
export function topModels(tally: Tally): ModelUse[] {
  const models = new Map([...tally.models].map(([model, use]) => [model, { nano: use.nano, chats: new Set(use.chats) }]));
  const add = (chat: string, model: string, nano: number) => {
    const use = models.get(model) ?? { nano: 0, chats: new Set<string>() };
    use.nano += nano;
    use.chats.add(chat);
    models.set(model, use);
  };
  for (const { chat, billed } of tally.agents.values()) {
    for (const [model, nano] of billed) add(chat, model, nano);
  }
  for (const [uri, turns] of tally.turns) {
    const chat = uri.split('/')[1];
    if (tally.agents.has(chat) || tally.seen.has(chat)) continue;
    for (const { costs } of turns.values()) {
      for (const [model, nano] of Object.entries(costs)) add(chat, model, nano);
    }
  }
  const total = [...models.values()].reduce((sum, use) => sum + use.nano, 0);
  return [...models].filter(([, use]) => use.nano > 0)
    .sort((a, b) => b[1].nano - a[1].nano)
    .slice(0, 5)
    .map(([model, use]) => ({
      model, chats: use.chats.size, perChat: use.nano / 1e9 / use.chats.size, share: use.nano / total * 100,
    }));
}
