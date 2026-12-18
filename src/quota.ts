import { open, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/** A Copilot balance stamped with the log line's local time. */
export interface Reading {
  at: number;
  /** The monthly allowance in credits. */
  quota: number;
  percentRemaining: number;
  /** Credits spent past the allowance. */
  additionalUsageUsed?: number;
  resetDate?: string;
  unlimited: boolean;
}

/**
 * Per account, oldest first: its earliest reading, or the newest one older than 35 days, then the
 * last reading of each local day, the first after a missing day and both sides of a monthly reset.
 */
export type Records = { [login: string]: Reading[] };

export interface DayUsage {
  day: number;
  used?: number;
  /** One interval's total, shared by its striped days; never a per-day amount. */
  gap?: { from: number; to: number; used: number };
}

/**
 * A reading with the account its window's log named last: `null` when that account is anonymous
 * or unreadable, `undefined` when the log holds no account line before the reading.
 */
export interface Found {
  login?: string | null;
  reading: Reading;
}

/**
 * A window's Copilot Chat log: bytes read, the file's modification time, the latest account line's
 * login, and the time of the latest Trace line.
 */
interface WindowLog {
  size: number;
  modified?: number;
  login?: string | null;
  traceAt?: number;
}

/** What has been read so far of one VS Code session's logs. */
export interface LogState {
  windows: Map<string, WindowLog>;
  /** Every account line seen, from all windows. */
  logins: Array<{ at: number; login: string | null }>;
  /** Byte offsets by file ID, so a renamed agent host log keeps its offset. */
  agentOffsets?: Map<bigint, number>;
  /** First agent host timing line for each Codex or Claude turn. */
  turnStarts?: Map<string, number>;
}

const DAYS_KEPT = 35;
// `2026-09-23 10:04:50.301 [trace] [ChatQuota] processQuotaHeaders: {...}`, stamped in local time.
const LINE =
  /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}) \[\w+\] (?:\[ChatQuota\] process\w+: (.*)|Got Copilot token for (.*))/gm;
const TRACE = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}) \[trace\] /gm;
// GitHub logins, including the underscore of enterprise managed users.
const LOGIN = /^[a-z\d](?:[a-z\d_-]*[a-z\d])?$/i;

/** Validates a logged quota payload or a saved reading. */
export function toReading(at: unknown, value: unknown): Reading | undefined {
  if (typeof at !== "number" || !Number.isFinite(at) || typeof value !== "object" || value === null)
    return;
  const { quota, percentRemaining, additionalUsageUsed, resetDate, unlimited } = value as {
    [key: string]: unknown;
  };
  if (
    typeof quota !== "number" ||
    !Number.isFinite(quota) ||
    typeof unlimited !== "boolean" ||
    typeof percentRemaining !== "number" ||
    !(percentRemaining >= 0 && percentRemaining <= 100)
  )
    return;
  // Copilot holds the percentage at 0 while spending goes past the allowance.
  const overage =
    percentRemaining === 0 &&
    typeof additionalUsageUsed === "number" &&
    Number.isFinite(additionalUsageUsed) &&
    additionalUsageUsed > 0;
  return {
    at,
    quota,
    percentRemaining,
    ...(overage ? { additionalUsageUsed } : {}),
    ...(typeof resetDate === "string" ? { resetDate } : {}),
    unlimited: unlimited || quota === -1,
  };
}

/**
 * Reads new lines from every Copilot Chat window and the shared agent host log.
 * A log that shrank was emptied or rotated, so it is read again from its start.
 */
export async function readLogs(session: string, state: LogState, records: Records = {}): Promise<Found[]> {
  const found: Found[] = [];
  const names = await readdir(session).catch(() => []);
  for (const name of names.filter((name) => /^window\d+$/.test(name))) {
    const folder = join(session, name, "exthost", "GitHub.copilot-chat");
    const file = join(folder, "GitHub Copilot Chat.log");
    try {
      const { size, mtimeMs } = await stat(file);
      let window = state.windows.get(name);
      if (!window) {
        window = { size: 0 };
        state.windows.set(name, window);
        // Rotated copies hold the window's earlier lines, from `.6.log` the oldest to `.1.log` the newest.
        const rotated = (await readdir(folder)).filter((entry) =>
          /^GitHub Copilot Chat\.\d\.log$/.test(entry),
        );
        for (const copy of rotated.sort().reverse())
          parse(await readFile(join(folder, copy), "utf8"), window, state, found);
      }
      window.modified = mtimeMs;
      if (size < window.size) window.size = 0;
      if (size > window.size) {
        const { text, end } = await readLines(file, window.size, size);
        parse(text, window, state, found);
        window.size = end;
      }
    } catch {
      // A missing or unreadable log is tried again on the next call.
    }
  }
  const agents = names.filter((name) => /^agenthost(?:\.\d+)?\.log$/.test(name));
  if (agents.length) await readAgentLogs(session, agents, state, records, found);
  return found;
}

/** A shared agent host has no window login. Only use one the windows agree on. */
export function activeLogin(state: LogState): { login: string; since: number } | undefined {
  let active: string | undefined;
  for (const { login } of state.windows.values()) {
    if (login === undefined) continue;
    if (!login || (active && login !== active)) return;
    active = login;
  }
  if (!active) return;
  // Renewing the same token does not change ownership.
  const switched = state.logins.reduce((at, line) => line.login !== active ? Math.max(at, line.at) : at, 0);
  const since = state.logins.reduce((at, line) => line.at > switched ? Math.min(at, line.at) : at, Infinity);
  return { login: active, since };
}

const TURN_TIMING = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}) \[info\] \[AgentHostTurnTiming\] (.*)$/gm;
const CODEX_RESPONSE = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}) \[info\] \[CodexProxyService\] <<< CAPI response: status=2\d\d, contentType=.+?, headers=\[(.*)\]$/gm;

/** Same premium headers, in the same order, as Copilot Chat's processQuotaHeaders. */
function codexReading(at: number, headers: string): Reading | undefined {
  const value = /(?:^|, )x-quota-snapshot-premium_models: ([^, ]+)/i.exec(headers)?.[1] ??
    /(?:^|, )x-quota-snapshot-premium_interactions: ([^, ]+)/i.exec(headers)?.[1];
  if (!value) return;
  const fields = new URLSearchParams(value);
  const quota = Number(fields.get("ent"));
  const reset = Date.parse(fields.get("rst") ?? "");
  if (!(quota > 0) || !fields.get("rem")?.trim() || !(reset > at)) return;
  return toReading(at, {
    quota, percentRemaining: Number(fields.get("rem")), additionalUsageUsed: Number(fields.get("ov")),
    unlimited: false, resetDate: new Date(reset).toISOString(),
  });
}

function readTurnStarts(text: string, state: LogState): void {
  for (const [, stamp, payload] of text.matchAll(TURN_TIMING)) {
    const { provider, turnId } = parseLogLine(payload);
    if ((provider !== "claude" && provider !== "codex") || typeof turnId !== "string") continue;
    const starts = (state.turnStarts ??= new Map<string, number>());
    const at = localTime(stamp);
    if (Number.isFinite(at) && at < (starts.get(turnId) ?? Infinity)) starts.set(turnId, at);
  }
}

async function readAgentLogs(
  session: string, names: string[], state: LogState, records: Records, found: Found[],
): Promise<void> {
  const offsets = (state.agentOffsets ??= new Map<bigint, number>());
  const active = activeLogin(state);
  // When rotation has taken every token line, require a unique matching allowance and reset.
  const login = active?.login ?? (state.logins.length ? undefined : currentAccount(records));
  const saved = login && Object.hasOwn(records, login) ? records[login].at(-1) : undefined;
  const unique = saved && Object.values(records).filter(list => list.at(-1)?.quota === saved.quota).length === 1;
  let latest = saved;
  for (const entry of found) {
    if (login && (entry.login === login || (!active && entry.login === undefined)) &&
      (!latest || entry.reading.at > latest.at)) latest = entry.reading;
  }
  // Read numbered copies oldest first, followed by agenthost.log.
  const copy = (name: string) => Number(name.split(".")[1]) || 0;
  for (const name of names.sort((a, b) => copy(b) - copy(a))) {
    const file = join(session, name);
    try {
      const { ino, size } = await stat(file, { bigint: true });
      const offset = offsets.get(ino) ?? 0;
      if (offset === Number(size)) continue;
      const { text, end } = await readLines(file, offset > size ? 0 : offset, Number(size));
      offsets.set(ino, end);
      readTurnStarts(text, state);
      if (!login) continue;
      for (const [, stamp, headers] of text.matchAll(CODEX_RESPONSE)) {
        const at = localTime(stamp);
        if (at < (active?.since ?? 0) || (latest && at <= latest.at)) continue;
        const reading = codexReading(at, headers);
        if (!reading) continue;
        if (!active && (!unique || saved.quota !== reading.quota || resetAt(saved) !== resetAt(reading))) continue;
        if (latest && !advances(latest, reading)) continue;
        found.push({ login, reading });
        latest = reading;
      }
    } catch {
      // The next poll retries a busy or rotated file.
    }
  }
}

/** Reads the whole lines between two byte offsets; `end` is where the next read continues. */
export async function readLines(
  file: string,
  from: number,
  to: number,
): Promise<{ text: string; end: number }> {
  const buffer = Buffer.alloc(to - from);
  const handle = await open(file, "r");
  // Bytes past the end of a file that shrank stay zero, so they hold no line end.
  await handle.read(buffer, 0, buffer.length, from).finally(() => handle.close());
  const last = buffer.lastIndexOf(10);
  return { text: buffer.toString("utf8", 0, last + 1), end: from + last + 1 };
}

/** A partial or malformed log line has no usable fields. */
export function parseLogLine(line: string): Record<string, unknown> {
  try {
    const data = JSON.parse(line);
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

/** A date and time without an offset parses as local time. */
function localTime(stamp: string): number {
  return Date.parse(stamp.replace(" ", "T"));
}

function parse(text: string, window: WindowLog, state: LogState, found: Found[]): void {
  let trace: string | undefined;
  for (const [, stamp] of text.matchAll(TRACE)) trace = stamp;
  if (trace) window.traceAt = localTime(trace);
  for (const [, stamp, payload, login] of text.matchAll(LINE)) {
    const at = localTime(stamp);
    if (login !== undefined) {
      // Anonymous access logs the word `devDeviceId`; its usage belongs to no account.
      window.login =
        LOGIN.test(login) && login.toLowerCase() !== "devdeviceid" ? login.toLowerCase() : null;
      state.logins.push({ at, login: window.login });
      continue;
    }
    const reading = toReading(at, parseLogLine(payload));
    if (reading) found.push({ login: window.login, reading });
  }
}

/**
 * Names each reading's account: its window's latest account line, else the latest account line
 * of any window before the reading, else the saved account. Readings without one are dropped.
 */
export function assignAccounts(
  found: Found[],
  logins: LogState["logins"],
  saved?: string,
): Array<{ login: string; reading: Reading }> {
  const assigned: Array<{ login: string; reading: Reading }> = [];
  for (const { login, reading } of found) {
    let owner = login;
    if (owner === undefined) {
      let latest: LogState["logins"][number] | undefined;
      for (const line of logins)
        if (line.at <= reading.at && (!latest || line.at >= latest.at)) latest = line;
      owner = latest ? latest.login : saved;
    }
    if (owner) assigned.push({ login: owner, reading });
  }
  return assigned;
}

function localDay(at: number, offset = 0): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime();
}

/** A delayed receipt can show more use than a later Chat line. Only keep repeats to open a new day. */
function advances(latest: Reading, reading: Reading): boolean {
  if (newPeriod(latest, reading)) return true;
  if (latest.quota !== reading.quota) return false;
  const delta = used(reading) - used(latest);
  return delta > 0 || (delta === 0 && localDay(reading.at) > localDay(latest.at));
}

/** Regular Copilot snapshots have no login. Match the active account and its allowance before saving. */
export function addSessionReadings(records: Records, logs: LogState, readings: Reading[], now: number): Records {
  if (!readings.length) return records;
  const active = activeLogin(logs);
  if (!active || !Object.hasOwn(records, active.login)) return records;
  const { login, since } = active;
  let latest = records[login].at(-1);
  if (!latest || latest.unlimited || latest.quota <= 0) return records;
  const added = [];
  for (const reading of readings.sort((a, b) => a.at - b.at)) {
    if (reading.at < since || reading.at > now || reading.unlimited || reading.quota !== latest.quota) continue;
    if (!reading.resetDate || !(resetAt(reading) > now)) continue;
    if (resetAt(reading) !== resetAt(latest) && !newPeriod(latest, reading)) continue;
    if (!advances(latest, reading)) continue;
    added.push({ login, reading });
    latest = reading;
  }
  return added.length ? addReadings(records, added, now) : records;
}

/**
 * Keeps each account's earliest reading, the last of each local day, the first after a missing day
 * and both sides of a monthly reset, for 35 days, plus the newest older reading while newer ones
 * remain. Keeping a gap's first returning reading stops later polls from adding to its total.
 * Readings stamped later than `now` are dropped, since they would stay the latest.
 */
export function addReadings(
  records: Records,
  added: Array<{ login: string; reading: Reading }>,
  now: number,
): Records {
  const cutoff = localDay(now, -DAYS_KEPT);
  const next: Records = {};
  for (const login of new Set([...Object.keys(records), ...added.map((entry) => entry.login)])) {
    const saved = Object.hasOwn(records, login) ? records[login] : [];
    const combined = [
      ...saved,
      ...added.filter((entry) => entry.login === login).map((entry) => entry.reading),
    ].sort((a, b) => a.at - b.at);
    const readings: Reading[] = [];
    for (const reading of combined) {
      const last = readings.at(-1);
      if (reading.at > now || reading.at === last?.at) continue;
      // Chat can repeat a cached balance after a session already reported higher use.
      if (last && last.quota === reading.quota && last.resetDate &&
        resetAt(last) === resetAt(reading) && reading.at < resetAt(last) && used(reading) < used(last)) continue;
      readings.push(reading);
    }
    const recent = readings.findIndex((reading) => reading.at >= cutoff);
    if (recent < 0) continue;
    const all = readings.slice(Math.max(0, recent - 1));
    next[login] = all.filter(
      (reading, index) =>
        index === 0 ||
        index === all.length - 1 ||
        localDay(reading.at) > localDay(all[index - 1].at, 1) ||
        newPeriod(all[index - 1], reading) ||
        localDay(reading.at) !== localDay(all[index + 1].at) ||
        newPeriod(reading, all[index + 1]),
    );
  }
  return next;
}

/** The account Copilot reported for last. */
export function currentAccount(records: Records): string | undefined {
  let current: string | undefined;
  for (const [login, readings] of Object.entries(records)) {
    if (!current || readings.at(-1)!.at > records[current].at(-1)!.at) current = login;
  }
  return current;
}

/** The share of the allowance used, past 100 once spending goes beyond the allowance. */
function used(reading: Reading): number {
  const overage =
    reading.quota > 0 ? ((reading.additionalUsageUsed ?? 0) / reading.quota) * 100 : 0;
  return 100 - reading.percentRemaining + overage;
}

function resetAt(reading: Reading): number {
  return reading.resetDate === undefined ? Infinity : Date.parse(reading.resetDate);
}

/** The allowance has reset since the latest reading, and Copilot has not reported again. */
function expired(latest: Reading, now: number): boolean {
  return latest.at < resetAt(latest) && now >= resetAt(latest);
}

/**
 * `later` belongs to a newer allowance period. Copilot invents a reset date a month ahead when the
 * server sends none, so only a passed reset date counts.
 */
function newPeriod(earlier: Reading, later: Reading): boolean {
  return later.resetDate !== earlier.resetDate && later.at >= resetAt(earlier);
}

/** Only an increase across a whole missing local day is unassigned; ordinary overnights stay daily. */
function usageGap(earlier: Reading, later: Reading, beforeDay = earlier): DayUsage["gap"] {
  const reset = newPeriod(earlier, later);
  // A late reset snapshot may follow an old-period snapshot on the return day. The reset date
  // alone is not evidence of a missing day; check the last observation before that day as well.
  if (reset && localDay(later.at) <= localDay(beforeDay.at, 1)) return;
  let from = reset ? resetAt(earlier) : earlier.at;
  if (reset) {
    const observed = new Date(later.at);
    const nextMonth = Date.UTC(observed.getUTCFullYear(), observed.getUTCMonth() + 1, 1);
    // Several resets may have passed: the latest monthly balance says nothing about older months.
    if (resetAt(later) === nextMonth) {
      from = Math.max(from, Date.UTC(observed.getUTCFullYear(), observed.getUTCMonth(), 1));
    }
  }
  const amount = reset ? used(later) : used(later) - used(earlier);
  if (amount > 0 && localDay(later.at) > localDay(from, 1)) {
    return { from, to: later.at, used: amount };
  }
}

/**
 * The local day's last reading minus the last one before that day; across a reset, the day's spend
 * before the reset plus the new period's use. After a gap, count from the first returning reading.
 * `undefined` before the account's first reading.
 */
function usedOn(readings: Reading[], day: number): number | undefined {
  const dayReadings = readings.filter((reading) => reading.at < localDay(day, 1));
  const latest = dayReadings.at(-1);
  if (!latest) return;
  // Until an account has a reading before the day, the day counts from its first reading.
  const beforeDay = readings.filter((reading) => reading.at < day).at(-1) ?? readings[0];
  let base = beforeDay;
  const first = dayReadings.find((reading) => reading.at >= day);
  if (first && usageGap(base, first)) base = first;
  if (!newPeriod(base, latest)) return Math.max(0, used(latest) - used(base));
  const beforeReset = dayReadings.filter((reading) => !newPeriod(base, reading)).at(-1)!;
  const afterReset = dayReadings.find((reading) => newPeriod(base, reading))!;
  const gap = usageGap(beforeReset, afterReset, beforeDay);
  return Math.max(0, used(beforeReset) - used(base)) + Math.max(0, used(latest) - (gap?.used ?? 0));
}

/** Today's use, counted like any other day. */
export function todayUsed(readings: Reading[], now: number): number {
  return usedOn(readings, localDay(now)) ?? 0;
}

/** Each of the last 30 local days, oldest first, with its use. */
export function dailyUsed(readings: Reading[], now: number): DayUsage[] {
  const gaps = readings.flatMap((reading, index) => {
    let earlier = readings[index - 1];
    // Another window can repeat an old-period snapshot; resume an already observed period.
    if (earlier && newPeriod(earlier, reading)) {
      earlier = readings.slice(0, index).filter((entry) => entry.resetDate === reading.resetDate).at(-1) ?? earlier;
    }
    const beforeDay = readings.filter((entry) => entry.at < localDay(reading.at)).at(-1);
    const gap = earlier ? usageGap(earlier, reading, beforeDay) : undefined;
    return gap ? [gap] : [];
  }).reverse();
  return Array.from({ length: 30 }, (_, index) => {
    const day = localDay(now, index - 29);
    // The return day keeps its observed bar; the preceding days share the interval's placeholder.
    // A delayed reset can overlap an older gap; the newer period owns those days.
    const gap = gaps.find((gap) => day >= localDay(gap.from) && day < localDay(gap.to));
    return { day, used: usedOn(readings, day), ...(gap ? { gap } : {}) };
  });
}

export function monthUsed(readings: Reading[], now: number): number {
  const latest = readings.at(-1);
  return !latest || expired(latest, now) ? 0 : used(latest);
}

/**
 * The projected share used by the reset, counting the reading's UTC day in full.
 * Only a reset at the start of the next UTC month marks a known period.
 */
export function monthlyPace(reading: Reading, now: number): number | undefined {
  const observed = new Date(reading.at);
  const end = Date.UTC(observed.getUTCFullYear(), observed.getUTCMonth() + 1, 1);
  if (resetAt(reading) !== end || now >= end) return;
  return (used(reading) * new Date(end - 1).getUTCDate()) / observed.getUTCDate();
}

/** At most one decimal without a trailing zero, and a non-breaking space between thousands. */
export function formatNumber(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 1 }).replaceAll(",", "\u00a0");
}

/**
 * `3.1% | 76.5%`: today's share of the allowance, then the month used. `noTrace` means this window's
 * Copilot Chat channel is not at Trace, so its chats log no quota: until VS Code restarts, or until
 * the user sets Trace.
 */
export function statusText(records: Records, now: number, noTrace?: "restart" | "trace"): string {
  const login = currentAccount(records);
  const readings = login ? records[login] : [];
  const latest = readings.at(-1);
  if (!latest) {
    if (noTrace === "restart") return "Restart to see Credit usage";
    return noTrace === "trace" ? "Set Copilot Chat log level to Trace" : "Waiting for Copilot";
  }
  if (latest.unlimited) return "Unlimited Copilot quota";
  if (latest.quota <= 0) return "No Copilot credit allowance";
  return `${formatNumber(todayUsed(readings, now))}% | ${formatNumber(monthUsed(readings, now))}%`;
}

/** Saved records, with anything malformed dropped. */
export function loadRecords(value: unknown): Records {
  const records: Records = {};
  if (typeof value !== "object" || value === null) return records;
  for (const [login, list] of Object.entries(value)) {
    if (!LOGIN.test(login)) continue;
    const readings = (Array.isArray(list) ? list : [])
      .map((entry) => toReading((entry as { at?: unknown } | null)?.at, entry))
      .filter((reading): reading is Reading => reading !== undefined);
    if (readings.length) records[login] = readings;
  }
  return records;
}
