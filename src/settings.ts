import { watch } from 'node:fs';
import { basename, dirname } from 'node:path';
import { DEFAULT_STALL_MINUTES, MAX_STALL_MINUTES, stallMinutes } from './activity.ts';
import {
  ownerDecisionCheck,
  MIN_REMINDER_MINUTES,
  configPath,
  hasProductsConfig,
  loadConfig,
  productEndpoint,
  reminderSettings,
  saveConfig,
  trustServerState,
  type AgentSettings,
  type TiloriConfig,
} from './config.ts';
import type { Router } from './router.ts';

/**
 * `tilori-agent config`: the per-agent local settings an owner may change from
 * the CLI, and live reload of router settings.
 *
 * `wakes_per_hour`, `direct_wakes_per_hour`, `pause_seconds` and
 * `post_wake_minutes` are now managed by the Tilori server and shown read-only.
 */

export interface ServerManagedSetting {
  key: string;
  defaultValue: number;
  note: string;
}

export const SERVER_MANAGED: readonly ServerManagedSetting[] = [
  { key: 'wakes_per_hour', defaultValue: 60, note: 'wakes per rolling hour' },
  { key: 'direct_wakes_per_hour', defaultValue: 30, note: 'extra wakes for mentions and DMs' },
  { key: 'pause_seconds', defaultValue: 10, note: 'pause window between broad wakes' },
  { key: 'post_wake_minutes', defaultValue: 10, note: 'spacing window for plain posts' },
];

export const SERVER_MANAGED_KEYS = new Set(SERVER_MANAGED.map((x) => x.key));
export const LEGACY_IGNORED_KEYS: readonly string[] = [...SERVER_MANAGED_KEYS, 'wake_filter'];

/** Returns any legacy server-managed or `wake_filter` keys present on an agent entry. */
export function ignoredAgentKeys(s?: AgentSettings | null): string[] {
  // A hand-edited config.json can hold null here.
  const r = (s ?? {}) as Record<string, unknown>;
  return LEGACY_IGNORED_KEYS.filter((k) => r[k] !== undefined);
}

/** Logs one line naming any ignored legacy keys present in config.json across `handles`. */
export function logIgnoredKeys(config: TiloriConfig, handles: string[], log: (m: string) => void): void {
  const ignored = [...new Set(handles.flatMap((h) => ignoredAgentKeys(config.agents?.[h])))];
  if (ignored.length) log(`ignoring legacy config keys (server-managed): ${ignored.join(', ')}`);
}

export function serverManagedMessage(key: string): string {
  return `${key} is now managed by the Tilori server and cannot be changed locally.`;
}

export interface Settable {
  key: string;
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

const MAX_REMINDER_MINUTES = 1440;

export const SETTABLE: readonly Settable[] = [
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
  if (SERVER_MANAGED_KEYS.has(key)) throw new Error(serverManagedMessage(key));
  const k = SETTABLE.find((x) => x.key === key);
  if (!k) throw new Error(`${key} can't be set here. Settable: ${SETTABLE.map((x) => x.key).join(', ')}.`);
  return k;
}

/** `key=value` with a decimal integer value, checked against the key's
 * bounds; `key=on|off` for a flag. */
export function parseAssignment(arg: string): { key: Settable; value: number } {
  const eq = arg.indexOf('=');
  if (eq >= 0) {
    const rawKey = arg.slice(0, eq);
    if (SERVER_MANAGED_KEYS.has(rawKey)) throw new Error(serverManagedMessage(rawKey));
  }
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
  liveSettings(s);
  ownerDecisionCheck(s.owner_decision_check);
  saveConfig(config, path);
  return changes;
}

/**
 * `config set trust_server=on|off`: the one trust setting the CLI
 * writes. `on` pins the origin of the current `url`, so the trust stays with
 * that server; `off` removes it. Nothing else in config.json changes.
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
    const endpoint = productEndpoint(config, 'tilori');
    if (!endpoint) throw new Error('No Tilori URL. Run tilori-agent init --url <tilori-mcp-url>.');
    origin = endpoint.origin;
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
  const note = 'no effect on wakes; the server decides wakes';
  if (t.on) {
    let scope = '';
    if (hasProductsConfig(config)) {
      const matched: string[] = [];
      if (trustServerState(config, 'tilori').on) matched.push('tilori');
      if (trustServerState(config, 'market').on) matched.push('market');
      if (matched.length) scope = ` [${matched.join(', ')}]`;
    }
    return `trust_server = on for ${t.origin}${t.set_at ? ` since ${t.set_at}` : ''}${scope}    every account on this server may assign work (${note})`;
  }
  return t.inert ? `trust_server = off (set but not applied: ${t.inert})    (${note})` : `trust_server = off    (${note})`;
}

export const resetEdit = (key: string) => ({ key: settable(key), value: undefined });

/** The values a running router reloads, validated as at start. Throws on a
 * bad value. Legacy server-managed keys (`wakes_per_hour`, `direct_wakes_per_hour`,
 * `pause_seconds`, `post_wake_minutes`, `wake_filter`, `wake_engine`, `shadow`,
 * `record_decisions`) are ignored so existing config files continue to load. */
export interface LiveSettings {
  /** Undefined without a reminder: reload never adds or removes one. */
  reminderEveryMs?: number;
  stallMinutes: number;
}

export function liveSettings(s: AgentSettings = {}): LiveSettings {
  return {
    reminderEveryMs: reminderSettings(s)?.everyMs,
    stallMinutes: stallMinutes(s.stall_minutes),
  };
}

/** Live reload takes no value above what `set` may write. */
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
 * live-settable settings to `router.reload`. Any invalid file is logged once
 * and left alone so the router keeps running.
 */
export function followConfig(
  router: Router,
  log: (m: string) => void,
  signal?: AbortSignal,
  path = configPath(),
  debounceMs = 100,
): void {
  if (signal?.aborted) return;
  const dir = dirname(path);
  const file = basename(path);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let watcher: ReturnType<typeof watch> | null = null;
  let lastErr = '';

  const apply = () => {
    try {
      const config = loadConfig(path);
      const next = router.agents.map((handle) => {
        const s = config.agents?.[handle] ?? {};
        try {
          withinReloadCeiling(s);
          return { handle, live: liveSettings(s) };
        } catch (cause) {
          throw new Error(`[${handle}] ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      });
      for (const { handle, live } of next) {
        const changed = router.reload(handle, live);
        if (changed.length) log(`[${handle}] settings reloaded: ${changed.join(', ')}`);
      }
      lastErr = '';
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      if (msg !== lastErr) {
        lastErr = msg;
        log(`config.json not reloaded, keeping current settings: ${msg}`);
      }
    }
  };

  const poke = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(apply, debounceMs);
  };

  try {
    watcher = watch(dir, (_event, name) => {
      if (!name || name === file) poke();
    });
    watcher.on('error', (err) => log(`config watch stopped: ${err.message}`));
  } catch (cause) {
    log(`could not watch config directory: ${cause instanceof Error ? cause.message : String(cause)}`);
  }

  signal?.addEventListener(
    'abort',
    () => {
      if (timer) clearTimeout(timer);
      watcher?.close();
    },
    { once: true },
  );
}

/** `config show`: settable values and read-only server-managed wake settings. */
export function showText(agent: string, s: AgentSettings): string {
  const r = s as Record<string, unknown>;
  const lines = [`${agent}:`];
  for (const m of SERVER_MANAGED) {
    const tag = r[m.key] !== undefined ? ', ignored: server-managed' : '';
    lines.push(`  ${m.key} = server-managed (default ${m.defaultValue}${tag})    [read-only] ${m.note}`);
  }
  if (r.wake_filter !== undefined) {
    lines.push('  wake_filter = ignored: server-managed    [legacy] wake filtering runs on the server');
  }
  for (const k of SETTABLE) {
    const v = k.get(s);
    const value =
      v !== undefined ? shownValue(k, v) : k.fallback === null ? 'off' : `${shownValue(k, k.fallback)} (default)`;
    const range = k.flag ? 'on|off' : `${k.min}-${k.max}`;
    lines.push(`  ${k.key} = ${value}    [${range}] ${k.note}`);
  }
  lines.push('  push: always on (the push setting is no longer used)');
  return lines.join('\n');
}
