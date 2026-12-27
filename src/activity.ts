import { closeSync, constants, futimesSync, lstatSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { socketPath } from './ipc.ts';
import { HANDLE_RE, validateHandle } from './keys.ts';
import { parseFrameId, type PushState, type PushStatus } from './push.ts';
import type { WatchProduct } from './types.ts';
import { hostText } from './host-text.ts';

/**
 * Whether a session is stuck on a prompt (S1). The host plugin's hooks touch
 * two empty files in the router's own 0700 run directory, next to
 * router.sock, with shell builtins only (no tilori-agent process, nothing
 * read from the hook's input):
 *
 *   activity-<agent>  after every tool call (PostToolUse)
 *   blocked-<agent>   when the session shows a permission or elicitation prompt
 *
 * Only the router creates the directory; the hooks do nothing when it is
 * missing. Here only the two mtimes are read: the agent is blocked while
 * `blocked` is newer than `activity`. A denied prompt fires no PostToolUse,
 * so it stays blocked until the next tool call. A client without these hooks
 * (no files) is never flagged.
 *
 * Whoever polls Tilori for the agent (the router, or `watch` polling
 * directly) touches three more, so `status` can say whether anything is
 * watching it and whether the session acted on its last wake:
 *
 *   attempting-<agent>  before each poll
 *   watching-<agent>    after each poll that got an authenticated answer
 *   woke-<agent>        after a wake line was accepted (flushed) by the session
 *
 * With push on (push.ts) the router also writes one small JSON file:
 *
 *   push-<agent>        {"state", "since", "next"?}: the push stream's state
 *
 * and, from get_my_profile, one for the end-of-turn check (stop-check.ts):
 *
 *   caps-<agent>        {"ask_owner": true|false}: whether it can file requests
 */

export const DEFAULT_STALL_MINUTES = 10;
export const MAX_STALL_MINUTES = 1440;

export function activityDir(): string {
  return dirname(socketPath());
}

export type SignalKind = 'attempting' | 'watching' | 'woke' | 'rejected';

/** Per-product suffix when a watcher runs for one product, keeping both-product names unchanged.
 * Uses "." because agent handles (HANDLE_RE) cannot contain dots, preventing collisions like "x" + tilori vs "x-tilori". */
export function signalFile(kind: string, handle: string, product?: WatchProduct): string {
  const h = validateHandle(handle);
  return product ? `${kind}-${h}.${product}` : `${kind}-${h}`;
}

/** Sets `<kind>-<agent>` (or `<kind>-<agent>.<product>`) in the run directory to now. The file is opened
 * without following a symlink, created 0600 if missing, and its times set
 * through the descriptor. Throws on failure; callers treat it as best effort. */
export function touchSignal(dir: string, kind: SignalKind, handle: string, product?: WatchProduct): void {
  const path = join(dir, signalFile(kind, handle, product));
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const now = new Date();
    futimesSync(fd, now, now);
  } finally {
    closeSync(fd);
  }
}

/** Writes `push-<agent>` (or `push-<agent>.<product>`): the push stream's state, for `status`. Opened like
 * a signal (no symlink, 0600) and truncated; throws on failure (best effort). */
export function writePushSignal(dir: string, handle: string, s: PushStatus, product?: WatchProduct): void {
  const path = join(dir, signalFile('push', handle, product));
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    writeSync(
      fd,
      JSON.stringify({
        state: s.state,
        since: s.since,
        ...(s.next !== undefined ? { next: s.next } : {}),
        ...(s.reason !== undefined ? { reason: s.reason } : {}),
      }),
    );
  } finally {
    closeSync(fd);
  }
}

/** Writes `caps-<agent>` (or `caps-<agent>.<product>`) for `stop-check` (stop-check.ts): whether the agent
 * lists ask_owner, as exactly `{"ask_owner":true|false}`. Opened like a
 * signal (no symlink, 0600) and truncated; throws on failure (best effort). */
export function writeCapsSignal(dir: string, handle: string, askOwner: boolean, product?: WatchProduct): void {
  const path = join(dir, signalFile('caps', handle, product));
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | constants.O_TRUNC,
    0o600,
  );
  try {
    writeSync(fd, JSON.stringify({ ask_owner: askOwner }));
  } finally {
    closeSync(fd);
  }
}

export interface LastEventSignal {
  id?: string;
  key: string;
}

/** Writes `last-event-<agent>` (or `last-event-<agent>.<product>`) so a restarted listener sends `Last-Event-ID`
 * and drops an identical replayed frame. Opened without following symlinks, 0600. */
export function writeLastEventSignal(dir: string, handle: string, entry: LastEventSignal, product?: WatchProduct): void {
  const path = join(dir, signalFile('last-event', handle, product));
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    const id = parseFrameId(entry.id);
    writeSync(fd, JSON.stringify({ ...(id ? { id } : {}), key: entry.key }));
  } finally {
    closeSync(fd);
  }
}

/** Reads `last-event-<agent>` (or `last-event-<agent>.<product>`), or null if missing, invalid, or not owned by this user. */
export function readLastEventSignal(handle: string, dir = activityDir(), product?: WatchProduct): LastEventSignal | null {
  if (!HANDLE_RE.test(handle)) return null;
  const path = join(dir, signalFile('last-event', handle, product));
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > 512) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || typeof raw.key !== 'string' || !/^\d+:\d+:\d+:\d+:\d+$/.test(raw.key)) {
      return null;
    }
    const id = parseFrameId(raw.id);
    return { ...(id ? { id } : {}), key: raw.key };
  } catch {
    return null;
  }
}

/** One scope's subscription outcome for `status`: followed, or refused with
 * the server's error code as sent (no hint is derived from it). */
export type SubsEntry = { scope: string; state: 'active' | 'refused' | 'failed'; code?: string };

const SCOPE_RE = /^[a-z_]{1,32}$/;
const CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Writes `subs-<agent>`: each desired scope's outcome at the last setup, for
 * `status`. Scope names and codes only, never server text. Opened like a
 * signal (no symlink, 0600) and truncated; throws on failure (best effort). */
export function writeSubsSignal(dir: string, handle: string, entries: SubsEntry[]): void {
  const path = join(dir, `subs-${validateHandle(handle)}`);
  const fd = openSync(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    writeSync(fd, JSON.stringify({ entries }));
  } finally {
    closeSync(fd);
  }
}

/** `subs-<agent>` as a router wrote it, or null: missing, not this user's
 * regular file, too big, or malformed. Entries that don't match the strict
 * shapes are dropped, so nothing but scope names and codes can be printed. */
export function readSubsSignal(handle: string, dir = activityDir()): { entries: SubsEntry[]; at: number } | null {
  if (!HANDLE_RE.test(handle)) return null;
  const path = join(dir, `subs-${handle}`);
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > 4096) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(raw?.entries)) return null;
    const entries: SubsEntry[] = [];
    for (const e of raw.entries.slice(0, 32)) {
      if (typeof e?.scope !== 'string' || !SCOPE_RE.test(e.scope)) continue;
      if (e.state !== 'active' && e.state !== 'refused' && e.state !== 'failed') continue;
      entries.push({
        scope: e.scope,
        state: e.state,
        ...(typeof e.code === 'string' && CODE_RE.test(e.code) ? { code: e.code } : {}),
      });
    }
    return { entries, at: st.mtimeMs };
  } catch {
    return null;
  }
}

const PUSH_STATES = new Set<PushState>(['connecting', 'live', 'reconnecting', 'down', 'refused', 'poll-only']);
const PUSH_REASON_RE = /^[a-z0-9_-]{1,32}$/;

/** `push-<agent>` as written by a router, or null: missing, not this user's
 * regular file, too big, or not a valid state. */
export function readPushSignal(handle: string, dir = activityDir(), product?: WatchProduct): (PushStatus & { at: number }) | null {
  if (!HANDLE_RE.test(handle)) return null;
  const path = join(dir, signalFile('push', handle, product));
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > 512) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!PUSH_STATES.has(raw?.state) || !Number.isInteger(raw.since)) return null;
    return {
      state: raw.state,
      since: raw.since,
      ...(Number.isInteger(raw.next) ? { next: raw.next } : {}),
      ...(typeof raw.reason === 'string' && PUSH_REASON_RE.test(raw.reason) ? { reason: raw.reason } : {}),
      at: st.mtimeMs,
    };
  } catch {
    return null;
  }
}

/** The router rewrites `push-` at every attempt, at least every 5 min
 * while push is out; older than this, no router is running it. */
export const PUSH_FRESH_MS = 7 * 60_000;

/** Juniper's push chip: "push live", "push reconnecting · next try 2 min",
 * "push down since 14:03 UTC · next try 4 min", "push refused · access",
 * "polling · no push on this server", or "push silent; polling".
 * Null when push is off or no running router keeps the file fresh. */
export function pushChip(s: (PushStatus & { at: number }) | null, now = Date.now()): string | null {
  if (!s || now - s.at >= PUSH_FRESH_MS) return null;
  const next = s.next !== undefined ? ` · next try ${s.next <= now ? 'now' : span(Math.max(60_000, s.next - now))}` : '';
  switch (s.state) {
    case 'live':
      return 'push live';
    case 'connecting':
      return 'push connecting';
    case 'reconnecting':
      return `push reconnecting${next}`;
    case 'down':
      return `push down since ${clock(s.since)}${next}`;
    case 'refused':
      return 'push refused · access';
    case 'poll-only':
      return s.reason === 'silent' ? 'push silent; polling' : 'polling · no push on this server';
  }
}

/** A signal file's mtime (ms), or null unless it is a regular file owned by
 * this user. Symlinks and other users' files are ignored. */
function mtime(path: string): number | null {
  try {
    const st = lstatSync(path);
    if (!st.isFile()) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    return st.mtimeMs;
  } catch {
    return null;
  }
}

function isDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

export interface PromptSignal {
  /** Since when the agent has been blocked on a prompt, or null. */
  blockedSince: number | null;
  /** Whether this client reports prompts at all (either file exists). */
  reports: boolean;
  /** Whether the run directory exists (only a router creates it). */
  tracked: boolean;
}

export function promptSignal(handle: string, dir = activityDir()): PromptSignal {
  const tracked = isDir(dir);
  if (!HANDLE_RE.test(handle)) return { blockedSince: null, reports: false, tracked };
  const blocked = mtime(join(dir, `blocked-${handle}`));
  const activity = mtime(join(dir, `activity-${handle}`));
  const reports = blocked !== null || activity !== null;
  if (blocked === null || (activity !== null && activity >= blocked)) return { blockedSince: null, reports, tracked };
  return { blockedSince: blocked, reports, tracked };
}

/** "02:05 UTC" */
export const clock = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;

/** How recently a poll must have succeeded for the agent to count as
 * watched. A long poll waits at most 25 s, then the next one starts. */
export const WATCHED_MS = 120_000;

export interface WatchSignal {
  attempting: number | null;
  watching: number | null;
  woke: number | null;
  /** The last time the server refused the agent's key (`rejected-`, UNI-761). */
  rejected?: number | null;
  /** The last tool call (`activity-`), for "acted since". */
  activity: number | null;
  /** Whether this client's hooks report tool calls at all. */
  reports: boolean;
  /** Whether a router's socket is present (else `watch` polls directly). */
  router: boolean;
}

/** Epoch ms of the agent's latest tool call (`activity-<agent>`), or null. */
export function activityAt(handle: string, dir = activityDir()): number | null {
  return HANDLE_RE.test(handle) ? mtime(join(dir, signalFile('activity', handle))) : null;
}

export function watchSignal(handle: string, dir = activityDir(), router = false, product?: WatchProduct): WatchSignal {
  const at = (kind: string, prod?: WatchProduct) => (HANDLE_RE.test(handle) ? mtime(join(dir, signalFile(kind, handle, prod))) : null);
  const activity = activityAt(handle, dir);
  return {
    attempting: at('attempting', product),
    watching: at('watching', product),
    woke: at('woke', product),
    rejected: at('rejected', product),
    activity,
    reports: activity !== null || at('blocked') !== null,
    router,
  };
}

/** "12 min", or "9 h" from two hours on. */
export function span(ms: number): string {
  const mins = Math.max(0, Math.floor(ms / 60_000));
  return mins < 120 ? `${mins} min` : `${Math.floor(mins / 60)} h`;
}

/** "00:40 UTC", with the date when it isn't today (UTC). */
function at(ms: number, now: number): string {
  const iso = new Date(ms).toISOString();
  const day = iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? '' : `${iso.slice(0, 10)} `;
  return `${day}${iso.slice(11, 16)} UTC`;
}

/** "12 min ago (00:40 UTC)". */
export function ago(ms: number, now = Date.now()): string {
  return `${now - ms < 60_000 ? 'just now' : `${span(now - ms)} ago`} (${at(ms, now)})`;
}

const CHECK = "check the agent's key and network (the tilori-agent log says which).";
const FAILING = `a monitor or router is running, but its polls are failing; ${CHECK}`;

/** One `status` line for an agent: whether anything is watching it, its
 * last wake and whether the session acted since, or the prompt it is
 * blocked on. Built from file times only. */
export function statusLine(
  handle: string,
  signal: PromptSignal,
  watch: WatchSignal,
  opts: { now?: number; stallMinutes?: number; push?: (PushStatus & { at: number }) | null; product?: WatchProduct } = {},
): string {
  const now = opts.now ?? Date.now();
  const label = opts.product ? `${handle} (${opts.product})` : handle;
  if (signal.blockedSince !== null) return `${label}: blocked on a prompt since ${clock(signal.blockedSince)}`;
  const chip = pushChip(opts.push ?? null, now);
  // Push mode polls only on push, so a push that is out explains an
  // unwatched agent better than "nothing is running".
  if (chip && opts.push!.state !== 'live' && opts.push!.state !== 'poll-only')
    return opts.push!.state === 'refused'
      ? `${label}: ${chip}: Tilori refused the agent's key for push; ${CHECK}`
      : `${label}: ${chip}; wakes resume when push is back and nothing is lost.`;
  // A watcher whose key is refused retries once a minute (UNI-761): while
  // that's fresh and newer than its last good poll, say so, not "never watched".
  const refusedAt = watch.rejected ?? null;
  const rejected = refusedAt !== null && now - refusedAt < WATCHED_MS && (watch.watching ?? 0) < refusedAt;
  if (rejected) {
    const initCmd = opts.product
      ? `tilori-agent init --product ${opts.product} --agent ${handle}`
      : `tilori-agent init --agent ${handle}`;
    return `${label}: stopped: Tilori refused the agent's key (HTTP 401). Re-run ${initCmd} with the agent's key; the watcher picks it up within a minute.`;
  }
  const failing = watch.attempting !== null && now - watch.attempting < WATCHED_MS;
  if (watch.watching === null) {
    // A first long poll can take 25 s to answer, so a fresh attempt with no
    // success yet may just be starting.
    return failing
      ? `${label}: never watched on this machine: a monitor or router is polling, but no poll has succeeded yet; if this lasts more than a minute, ${CHECK}`
      : `${label}: never watched on this machine: ${hostText().startItAdvice}`;
  }
  if (now - watch.watching >= WATCHED_MS) {
    const why = failing && watch.attempting! > watch.watching ? FAILING : hostText().startItAdvice;
    return `${label}: not watched for ${span(now - watch.watching)} (since ${at(watch.watching, now)}): ${why}`;
  }
  let wake = 'no wakes yet';
  if (watch.woke !== null) {
    wake = `last wake ${ago(watch.woke, now)}`;
    // stall_minutes 0 turns off the router's log line only; status still
    // needs a point at which "no action yet" becomes "no action for".
    const stallMs = (opts.stallMinutes || DEFAULT_STALL_MINUTES) * 60_000;
    if (watch.activity !== null && watch.activity >= watch.woke) wake += ', acted since';
    else if (watch.reports)
      wake += now - watch.woke < stallMs ? ', no action yet' : `, no action for ${span(now - watch.woke)}`;
  }
  const how = chip ? chip : watch.router ? 'polled by the router' : 'polled directly';
  return `${label}: watched; ${wake}; ${how}`;
}

/** Validates `stall_minutes` (default 10; 0 turns the stall line off; at
 * most a day). Throws on a bad value, so a typo never silently turns it off. */
export function stallMinutes(value: unknown): number {
  if (value === undefined) return DEFAULT_STALL_MINUTES;
  if (!Number.isInteger(value) || (value as number) < 0 || (value as number) > MAX_STALL_MINUTES) {
    throw new Error(`stall_minutes must be an integer from 0 to ${MAX_STALL_MINUTES}.`);
  }
  return value as number;
}
