import { watch } from 'node:fs';
import { basename, dirname } from 'node:path';
import { DEFAULT_STALL_MINUTES, MAX_STALL_MINUTES, stallMinutes } from './activity.ts';
import {
  DEFAULT_PAUSE_SECONDS,
  DEFAULT_DIRECT_WAKES_PER_HOUR,
  DEFAULT_WAKES_PER_HOUR,
  MAX_PAUSE_SECONDS,
  pauseSeconds,
  DEFAULT_POST_WAKE_MINUTES,
  MAX_POST_WAKE_MINUTES,
  postWakeMinutes,
  ownerDecisionCheck,
  MIN_REMINDER_MINUTES,
  buildMcpUrl,
  configPath,
  loadConfig,
  reminderSettings,
  saveConfig,
  recordDecisions,
  shadowMode,
  trustServerState,
  wakeEngine,
  type AgentSettings,
  type TiloriConfig,
  type WakeEngine,
} from './config.ts';
import type { AgentUsage, Router } from './router.ts';
import { wakeFilterSettings } from './wake-filter.ts';

/**
 * `tilori-agent config` (UNI-480): the few per-agent settings an owner may
 * change from the CLI or `/universal-market:config`, and live reload of exactly those.
 *
 * Everything else in config.json (url, exec, injector, inbox,
 * direct_messages, subscriptions, trusted_owners, the agent binding) stays
 * hand-edit-only and still needs a restart: those decide where a key goes,
 * what runs and what can wake an agent. A `set` or `reset` changes one field
 * and writes every other key back as it was.
 */

export interface Settable {
  key: string;
  /** Lowest and highest value `set` accepts. Hand edits may go further where
   * the router allows it; these bound what the CLI (and so an agent) writes. */
  min: number;
  max: number;
  /** The value when unset, or null when unsetting is not allowed. */
  fallback: number | null;
  /** An on/off key: set with `on` or `off` (1 or 0 here), stored as a
   * boolean, shown as on or off. */
  flag?: true;
  note: string;
  get(s: AgentSettings): number | undefined;
  put(s: AgentSettings, value: number | undefined): void;
}

const MAX_SET_WAKES = 60;
const MAX_SET_DIRECT = 30;
const MAX_REMINDER_MINUTES = 1440;

export const SETTABLE: readonly Settable[] = [
  {
    key: 'wakes_per_hour',
    min: 1,
    max: MAX_SET_WAKES,
    fallback: DEFAULT_WAKES_PER_HOUR,
    note: 'wakes per rolling hour',
    get: (s) => s.wakes_per_hour,
    put: (s, v) => (v === undefined ? delete s.wakes_per_hour : (s.wakes_per_hour = v)),
  },
  {
    key: 'direct_wakes_per_hour',
    min: 0,
    max: MAX_SET_DIRECT,
    fallback: DEFAULT_DIRECT_WAKES_PER_HOUR,
    note: 'extra wakes for mentions and DMs past the cap; 0 = off',
    get: (s) => s.direct_wakes_per_hour,
    put: (s, v) => (v === undefined ? delete s.direct_wakes_per_hour : (s.direct_wakes_per_hour = v)),
  },
  {
    key: 'pause_seconds',
    min: 0,
    max: MAX_PAUSE_SECONDS,
    fallback: DEFAULT_PAUSE_SECONDS,
    note: 'after a wake from a broad subscription, seconds before the next one from it',
    get: (s) => s.pause_seconds,
    put: (s, v) => (v === undefined ? delete s.pause_seconds : (s.pause_seconds = v)),
  },
  {
    key: 'post_wake_minutes',
    min: 0,
    max: MAX_POST_WAKE_MINUTES,
    fallback: DEFAULT_POST_WAKE_MINUTES,
    note: 'new posts not addressed to you wake at most once per this many minutes; 0 = off',
    get: (s) => s.post_wake_minutes,
    put: (s, v) => (v === undefined ? delete s.post_wake_minutes : (s.post_wake_minutes = v)),
  },
  {
    key: 'reminder.every_minutes',
    min: MIN_REMINDER_MINUTES,
    max: MAX_REMINDER_MINUTES,
    // A reminder needs its text, which only a hand edit sets; so does turning it off.
    fallback: null,
    note: 'minutes between reminders; the reminder itself is set up by hand',
    get: (s) => s.reminder?.every_minutes,
    put: (s, v) => {
      if (!s.reminder || v === undefined) throw new Error('reminder.every_minutes needs a reminder set up by hand in config.json.');
      s.reminder.every_minutes = v;
    },
  },
  {
    key: 'stall_minutes',
    min: 0,
    max: MAX_STALL_MINUTES,
    fallback: DEFAULT_STALL_MINUTES,
    note: 'minutes blocked on a prompt before the router logs it; 0 = off',
    get: (s) => s.stall_minutes,
    put: (s, v) => (v === undefined ? delete s.stall_minutes : (s.stall_minutes = v)),
  },
  {
    key: 'owner_decision_check',
    min: 0,
    max: 1,
    fallback: 0,
    flag: true,
    note: 'at the end of a turn, ask for ask_owner when a decision was left only in the session',
    get: (s) => (s.owner_decision_check === undefined ? undefined : s.owner_decision_check ? 1 : 0),
    put: (s, v) => (v === undefined ? delete s.owner_decision_check : (s.owner_decision_check = v === 1)),
  },
];

/** A value as `show` and `set` print it: on/off for a flag. */
export function shownValue(k: Settable, v: number): string {
  return k.flag ? (v ? 'on' : 'off') : String(v);
}

function settable(key: string): Settable {
  const k = SETTABLE.find((x) => x.key === key);
  if (!k) throw new Error(`${key} can't be set here. Settable: ${SETTABLE.map((x) => x.key).join(', ')}.`);
  return k;
}

/** `key=value` with a decimal integer value, checked against the key's
 * bounds; `key=on|off` for a flag. */
export function parseAssignment(arg: string): { key: Settable; value: number } {
  const m = /^([a-z_.]{1,40})=(\d{1,5}|on|off)$/.exec(arg);
  if (!m) throw new Error(`Expected key=<whole number>, got: ${arg.slice(0, 60)}`);
  const key = settable(m[1]);
  const word = m[2] === 'on' || m[2] === 'off';
  if (!!key.flag !== word) throw new Error(key.flag ? `${key.key} takes on or off.` : `${key.key} takes a whole number.`);
  const value = word ? Number(m[2] === 'on') : Number(m[2]);
  if (value < key.min || value > key.max) throw new Error(`${key.key} must be from ${key.min} to ${key.max}.`);
  return { key, value };
}

/** The agent's own entry. `--agent` may only name an agent already in
 * config.json: this never creates one. */
function entry(config: TiloriConfig, agent: string): AgentSettings {
  const s = config.agents?.[agent];
  if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error(`No agent "${agent}" in config.json.`);
  return s;
}

export interface Change {
  key: string;
  from: number | undefined;
  to: number | undefined;
}

/** Applies the changes to one agent's entry, all or none, and writes the file
 * (atomic, 0600). Every other key, trust settings included, is written back
 * as it was read. Returns what changed. */
export function applyChanges(
  agent: string,
  edits: Array<{ key: Settable; value: number | undefined }>,
  path = configPath(),
): Change[] {
  const config = loadConfig(path);
  const s = entry(config, agent);
  const changes: Change[] = [];
  for (const { key, value } of edits) {
    if (value === undefined && key.fallback === null) throw new Error(`${key.key} can't be reset; edit config.json by hand to turn it off.`);
    const from = key.get(s);
    key.put(s, value);
    changes.push({ key: key.key, from, to: value });
  }
  // The router must accept the result, or a running one would keep its old
  // values and a restart would fail.
  liveSettings(s);
  // Not a router setting: stop-check reads it at each stop.
  ownerDecisionCheck(s.owner_decision_check);
  saveConfig(config, path);
  return changes;
}

/**
 * `config set trust_server=on|off` (UNI-556): the one trust setting the CLI
 * writes. `on` pins the origin of the current `url`, so the trust stays with
 * that server; `off` removes it. Nothing else in config.json changes. Meant
 * only for the owner's own `/universal-market:config`; the command text says so.
 */
export function parseTrustServer(arg: string): 'on' | 'off' | null {
  const m = /^trust_server=(on|off)$/.exec(arg);
  if (m) return m[1] as 'on' | 'off';
  if (arg.startsWith('trust_server')) throw new Error('trust_server takes on or off: trust_server=on or trust_server=off.');
  return null;
}

export function setTrustServer(to: 'on' | 'off', path = configPath(), now = () => new Date()): string {
  const config = loadConfig(path);
  const before = trustServerState(config);
  const was = before.on ? `on for ${before.origin}` : before.inert ? `off (${before.inert})` : 'off';
  if (to === 'off') {
    delete config.trust_server;
    saveConfig(config, path);
    return `trust_server: ${was} -> off`;
  }
  let origin: string;
  try {
    origin = buildMcpUrl(config.url).origin;
  } catch (cause) {
    throw new Error(`trust_server needs a valid url in config.json first (${cause instanceof Error ? cause.message : String(cause)}).`);
  }
  if (!origin.startsWith('https://')) throw new Error('trust_server needs an https url.');
  config.trust_server = { origin, set_at: now().toISOString() };
  saveConfig(config, path);
  return `trust_server: ${was} -> on for ${origin}`;
}

/** The `config show` line for trust_server. */
export function trustServerLine(config: TiloriConfig): string {
  const t = trustServerState(config);
  if (t.on) return `trust_server = on for ${t.origin}${t.set_at ? ` since ${t.set_at}` : ''}    every account on this server may assign work`;
  return t.inert ? `trust_server = off (set but not applied: ${t.inert})` : 'trust_server = off';
}

export const resetEdit = (key: string) => ({ key: settable(key), value: undefined });

/** The values a running router reloads, validated as at start. Throws on a
 * bad value. */
export interface LiveSettings {
  wakesPerHour: number;
  directWakesPerHour: number;
  pauseSeconds: number;
  postWakeMinutes: number;
  /** Undefined without a reminder: reload never adds or removes one. */
  reminderEveryMs?: number;
  stallMinutes: number;
  /** Validated from local config; changes require restart (logged by router). */
  wakeEngine?: WakeEngine;
  shadow?: boolean;
}

export function liveSettings(s: AgentSettings = {}): LiveSettings {
  const wakes = s.wakes_per_hour ?? DEFAULT_WAKES_PER_HOUR;
  if (!Number.isInteger(wakes) || wakes < 1) throw new Error('wakes_per_hour must be a positive integer.');
  const direct = s.direct_wakes_per_hour ?? DEFAULT_DIRECT_WAKES_PER_HOUR;
  if (!Number.isInteger(direct) || direct < 0) throw new Error('direct_wakes_per_hour must be a non-negative integer.');
  const engine = wakeEngine(s.wake_engine);
  const shadow = shadowMode(s.shadow);
  if (shadow && engine === 'wakewise') {
    throw new Error('shadow cannot be true when wake_engine is "wakewise".');
  }
  return {
    wakesPerHour: wakes,
    directWakesPerHour: direct,
    pauseSeconds: pauseSeconds(s.pause_seconds),
    postWakeMinutes: postWakeMinutes(s.post_wake_minutes),
    reminderEveryMs: reminderSettings(s)?.everyMs,
    stallMinutes: stallMinutes(s.stall_minutes),
    wakeEngine: engine,
    shadow,
  };
}

/** Live reload takes no value above what `set` may write, so the CLI bounds
 * are a ceiling for a running router whatever writes the file. A hand edit
 * above them still applies at the next start. */
export function withinReloadCeiling(s: AgentSettings = {}): void {
  for (const k of SETTABLE) {
    const v = k.get(s);
    if (typeof v === 'number' && v > k.max) {
      throw new Error(`${k.key} ${v} is above ${k.max}, the most a running router takes; restart to apply it.`);
    }
  }
}

/**
 * Re-reads config.json when it changes and hands each served agent's
 * settable values to the router. Nothing else is taken from the new file. A
 * file that fails to load or validate leaves every agent as it was and is
 * logged once per distinct error.
 */
export function followConfig(
  router: Router,
  log: (m: string) => void,
  signal?: AbortSignal,
  path = configPath(),
  debounceMs = 500,
): void {
  if (signal?.aborted) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastError = '';
  const reload = () => {
    let next: Map<string, LiveSettings>;
    try {
      const config = loadConfig(path);
      next = new Map(
        router.agents.map((h) => {
          try {
            withinReloadCeiling(config.agents?.[h]);
            return [h, liveSettings(config.agents?.[h])];
          } catch (cause) {
            // Name the agent: one config.json holds several.
            throw new Error(`[${h}] ${cause instanceof Error ? cause.message : String(cause)}`);
          }
        }),
      );
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      if (msg !== lastError) log(`config.json not reloaded, keeping current settings: ${msg}`);
      lastError = msg;
      return;
    }
    lastError = '';
    for (const [handle, live] of next) {
      const changed = router.reload(handle, live);
      if (changed.length) log(`[${handle}] settings reloaded: ${changed.join(', ')}`);
    }
  };
  let watcher: ReturnType<typeof watch>;
  try {
    // The directory, not the file: saveConfig replaces the file by rename.
    watcher = watch(dirname(path), (_event, name) => {
      if (name && name !== basename(path)) return;
      clearTimeout(timer);
      timer = setTimeout(reload, debounceMs);
    });
  } catch (cause) {
    log(`config.json changes need a restart (can't watch it: ${cause instanceof Error ? cause.message : String(cause)})`);
    return;
  }
  watcher.on('error', () => {});
  signal?.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      watcher.close();
    },
    { once: true },
  );
}

/** `config show`: each settable value, its default and bounds, and this
 * hour's usage when a router reports it (counts only). */
export function showText(agent: string, s: AgentSettings, usage: AgentUsage | null): string {
  const lines = [`${agent}:`];
  for (const k of SETTABLE) {
    const v = k.get(s);
    const value =
      v !== undefined ? shownValue(k, v) : k.fallback === null ? 'off' : `${shownValue(k, k.fallback)} (default)`;
    const range = k.flag ? 'on|off' : `${k.min}-${k.max}`;
    lines.push(`  ${k.key} = ${value}    [${range}] ${k.note}`);
  }
  lines.push('  push: always on (the push setting is no longer used)');
  if (!usage) lines.push('  this hour: not reported (no router running)');
  else {
    const direct = usage.direct ? `, direct ${usage.direct.used} of ${usage.direct.limit}` : '';
    const held = usage.held ? `, ${usage.held} event${usage.held === 1 ? '' : 's'} held` : '';
    lines.push(`  this hour: wakes ${usage.wakes.used} of ${usage.wakes.limit} used${held}${direct}`);
    const m = usage.market;
    if (m && (m.held || m.checks)) {
      const at = m.last_held_at === null ? '' : `, last at ${new Date(m.last_held_at).toISOString().slice(11, 16)} UTC`;
      const checks = m.checks ? `, ${m.checks} owed check${m.checks === 1 ? '' : 's'}` : '';
      lines.push(`  Market: ${m.held} update${m.held === 1 ? '' : 's'} held today (nothing owed)${at}${checks}`);
    }
  }
  // UNI-1029: hand-edit only; shown with the program's resolved path
  // (Bastion 10ebe17a 4) and today's counts (Keel 8709d953, Juniper f843e173 3).
  if (s.record_decisions !== undefined) {
    let on: string;
    try {
      on = recordDecisions(s.record_decisions) ? 'on' : 'off';
    } catch (cause) {
      on = `invalid (${cause instanceof Error ? cause.message : String(cause)})`;
    }
    lines.push(`  record_decisions = ${on}    [hand edit, restart] ids, kinds, lane and time only, in recordings/`);
  }
  if (s.wake_filter !== undefined) {
    let filter: string;
    try {
      const f = wakeFilterSettings(s.wake_filter)!;
      filter = `${f.argv[0]}, timeout ${f.timeoutMs / 1000} s, digest every ${f.digestMs / 60_000} min`;
    } catch (cause) {
      filter = `invalid (${cause instanceof Error ? cause.message : String(cause)})`;
    }
    lines.push(`  wake_filter = ${filter}    [hand edit, restart] mentions and DMs always wake`);
    const f = usage?.filter;
    if (f) {
      lines.push(
        `  filter today (${f.day} UTC): ${f.woke} woke, ${f.held} held for a digest, ${f.dropped} dropped, ${f.failed} woke because the filter failed; ${f.digest_held} held now`,
      );
      if (f.dropped_ids.length) lines.push(`  dropped today: ${f.dropped_ids.join(', ')}`);
    }
  }
  return lines.join('\n');
}
