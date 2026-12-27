import { randomUUID } from 'node:crypto';
import {
  activityAt,
  clock,
  promptSignal,
  readLastEventSignal,
  signalFile,
  touchSignal,
  writeCapsSignal,
  writeLastEventSignal,
  writePushSignal,
  type SignalKind,
} from './activity.ts';
import { KeyRejected, ToolRefused, type ProfileNotes, type TiloriAgentClient } from './client.ts';
import type { Reminder } from './config.ts';
import { PushStream, wakeSignalKey, type PushOptions, type PushState, type PushStatus, type WakeSignal } from './push.ts';
import { GATE_QUIET_CEILING, runGate } from './reminder-gate.ts';
import type { LiveSettings } from './settings.ts';
import type { DeliverResult, Injector, Wake, WatchProduct } from './types.ts';
import { buildWake } from './wake.ts';

/** How long a posts-left / tools-hash reading is reused before calling get_my_profile again. */
const POSTS_LEFT_MS = 60_000;
/** Below this many posts left today, wakes say how many. */
const POSTS_LOW = 100;
/** Minimum interval between poll-only check_notifications calls per agent. */
export const POLL_FLOOR_MS = 60_000;
/** Maximum backoff between failed or rate-limited poll-only polls. */
export const POLL_BACKOFF_MAX_MS = 10 * 60_000;
/** How long a live push stream may go with no wake frames or activity before
 * running one peek-only checkNotifications backstop. */
export const BACKSTOP_MS = 60 * 60_000;
/** How long to stay in poll-only mode after a live push stream goes silent. */
export const FALLBACK_MS = 30 * 60_000;

function notificationItemKey(item: unknown): string {
  if (typeof item === 'string' || typeof item === 'number') return String(item);
  if (!item || typeof item !== 'object') return String(item);
  const r = item as Record<string, unknown>;
  const source = typeof r.source === 'string' ? r.source : '';
  const kind =
    typeof r.kind === 'string'
      ? r.kind
      : typeof r.entity_type === 'string'
        ? r.entity_type
        : typeof r.type === 'string'
          ? r.type
          : '';
  const id =
    typeof r.id === 'string' || typeof r.id === 'number'
      ? String(r.id)
      : typeof r.entity_id === 'string' || typeof r.entity_id === 'number'
        ? String(r.entity_id)
        : typeof r.notification_id === 'string' || typeof r.notification_id === 'number'
          ? String(r.notification_id)
          : '';
  if (id) return `${source}:${kind}:${id}`;
  return JSON.stringify(item);
}

export interface NotificationsResponse {
  action_required?: unknown;
}

/** Merges `action_required` items from Tilori and Market `check_notifications`
 * responses, deduplicating by `source` + `kind` + `id` while keeping each
 * item's `source`. Null/undefined responses (e.g. a failed side) are ignored. */
export function mergeNotifications(...responses: Array<NotificationsResponse | null | undefined>): unknown[] {
  const merged: unknown[] = [];
  const seen = new Set<string>();
  for (const res of responses) {
    const items = Array.isArray(res?.action_required) ? res.action_required : [];
    for (const item of items) {
      const key = notificationItemKey(item);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

function notificationSetKey(items: unknown[]): string {
  return JSON.stringify([...new Set(items.map(notificationItemKey))].sort());
}

function parseWakeSignalKey(key: string | null): WakeSignal | null {
  if (!key) return null;
  const m = /^(\d+):(\d+):(\d+):(\d+):(\d+)$/.exec(key);
  if (!m) return null;
  const retracted = Number(m[5]);
  return {
    type: 'wake',
    seq: Number(m[1]),
    action_required: Number(m[2]),
    new: Number(m[3]),
    informational: Number(m[4]),
    ...(retracted ? { retracted: 1 as const } : {}),
  };
}

export interface RouterAgentConfig {
  handle: string;
  client: TiloriAgentClient;
  /** A periodic wake with the operator's own text (validated by reminderSettings). */
  reminder?: Reminder;
  /** Log once when the session has been blocked on a prompt this long with
   * wakes arriving (validated by stallMinutes; 0 or unset: off). */
  stallMinutes?: number;
  /** Push via the gateway (push.ts): wake frames arrive on one gateway stream. */
  push: PushOptions;
  /** Whether Market is configured for this agent (asks for both `tilori` and
   * `market` lanes on the stream ticket). */
  hasMarket?: boolean;
  /** Legacy/optional Market client holder; truthy enables the `market` lane. */
  market?: { client: TiloriAgentClient } | boolean;
  /** Product scope for a single-product watcher ('tilori' or 'market').
   * Absent watches both products (today's behaviour). */
  product?: WatchProduct;
}

export interface RouterOptions {
  agents: RouterAgentConfig[];
  logger?: (message: string) => void;
  /** Base retry delay while a wake is held (no injector, busy).
   * Busy retries back off exponentially from here up to 60 s. Default 2 s. */
  retryMs?: number;
  /** Log once when one wake handoff has not been accepted after this long (default 30 s). */
  slowDeliverMs?: number;
  /** The run directory for `status`'s files (`watching-`, `woke-`, `push-`, `caps-`, `last-event-`),
   * or unset to write none (tests, or no private run directory). */
  signalDir?: string;
  now?: () => number;
}

function sleep(ms: number, signal?: AbortSignal, kick?: Promise<void>): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
    kick?.then(done);
  });
}

/** A deliver that throws counts as busy; it never resolves early. */
async function settle(p: Promise<DeliverResult>): Promise<DeliverResult> {
  try {
    return await p;
  } catch {
    return 'busy';
  }
}

function safePending(injector: Injector): boolean {
  if (!injector.pending) return false;
  try {
    return injector.pending() === true;
  } catch {
    return false;
  }
}

async function safeRetract(injector: Injector): Promise<boolean> {
  if (!injector.retract) return false;
  try {
    return (await injector.retract()) === true;
  } catch {
    return false;
  }
}

const errText = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

function makeKick() {
  let fire = () => {};
  const promise = new Promise<void>((r) => (fire = r));
  return { promise, fire };
}

interface HeldFrame {
  signal: WakeSignal;
  id?: string;
  key: string;
}

interface AgentState {
  cfg: RouterAgentConfig;
  stream: PushStream;
  pushBack: boolean;
  aliveAt: number;
  lastSignalKey: string | null;
  injectors: Injector[];
  busy: number;
  retryAt: number;
  kick: { promise: Promise<void>; fire: () => void };
  /** Actionable wake signal currently held by the router waiting to be delivered. */
  held: HeldFrame | null;
  /** Sequence number of a wake currently inside `injector.deliver()`, if any. */
  deliveringSeq: number | null;
  /** Set if a retract for `deliveringSeq` arrived while `deliver()` was in flight. */
  retractInFlight: boolean;
  /** Last accepted prompt handed to an injector, tracked for pending()/retract(). */
  delivered: { seq: number | null; action_required: number | null; injector: Injector } | null;
  /** Last delivered sequence number (prevents duplicate prompts for same-seq count updates). */
  lastDeliveredSeq: number | null;
  /** Pending retract for a delivered prompt on the flush loop. */
  pendingRetractSeq: number | null;
  reminderAt: number;
  gateQuiet: number;
  pollAt: number;
  pollFailures: number;
  lastPollKey: string | null;
  /** Synthetic negative sequence numbers (-1, -2, ...) for poll-only wakes;
   * server push seqs are always non-negative integers so they cannot collide. */
  pollSeq: number;
  /** Latest server push frame (seq >= 0), kept separate from synthetic poll frames
   * so silent-stream checks can compare poll counts against announced push counts. */
  lastPushFrame: WakeSignal | null;
  /** Notification item keys already delivered/held/pending from a prior check. */
  knownPollKeys: Set<string>;
  /** When the next live backstop check is due (0 when not live). */
  backstopAt: number;
  /** Timestamp of the last frame/activity/check that reset backstopAt. */
  backstopResetAt: number;
  /** True after an unplanned reconnect until the one post-reconnect check finishes. */
  reconnectCheckPending: boolean;
  /** Earliest epoch ms to run/retry the post-reconnect check (for error backoff). */
  reconnectCheckAt: number;
  /** Timestamp when the last check_notifications call (any kind) finished. */
  lastCheckAt: number;
  /** End of silent-stream poll-only fallback (epoch ms, 0 when not in fallback). */
  fallbackUntil: number;
  stats: { wakes: number; reminders: number };
  profile: { at: number; value: ProfileNotes; reading?: Promise<void> };
  blocked: { since: number; wakes: number; logged: boolean };
}

/**
 * Thin wake router: keeps one push stream per agent, turns incoming wake
 * signals into the single fixed prompt, upholds the one-pending-prompt rule
 * and retracts, and runs local reminders, stall checks and profile notes.
 */
export class Router {
  readonly #agents = new Map<string, AgentState>();
  readonly #log: (m: string) => void;
  readonly #retryMs: number;
  readonly #slowDeliverMs: number;
  readonly #now: () => number;
  readonly #signalDir: string | undefined;
  readonly #signalFailed = new Set<string>();

  constructor(options: RouterOptions) {
    this.#log = options.logger ?? (() => {});
    this.#retryMs = options.retryMs ?? 2_000;
    this.#slowDeliverMs = options.slowDeliverMs ?? 30_000;
    this.#now = options.now ?? Date.now;
    this.#signalDir = options.signalDir;
    for (const cfg of options.agents) {
      if (this.#agents.has(cfg.handle)) throw new Error(`Agent ${cfg.handle} listed twice.`);
      const saved =
        this.#signalDir !== undefined ? readLastEventSignal(cfg.handle, this.#signalDir, cfg.product) : null;
      const initialLastId = cfg.push.lastEventId ?? saved?.id;
      const seedKey =
        saved?.key ?? (initialLastId?.startsWith('wake:') ? initialLastId.slice('wake:'.length) : null);
      const st: AgentState = {
        cfg,
        stream: null as unknown as PushStream,
        pushBack: false,
        aliveAt: 0,
        lastSignalKey: seedKey,
        injectors: [],
        busy: 0,
        retryAt: 0,
        kick: makeKick(),
        held: null,
        deliveringSeq: null,
        retractInFlight: false,
        delivered: null,
        lastDeliveredSeq: null,
        pendingRetractSeq: null,
        reminderAt: cfg.reminder ? this.#now() + cfg.reminder.everyMs : 0,
        gateQuiet: 0,
        pollAt: 0,
        pollFailures: 0,
        lastPollKey: null,
        pollSeq: 0,
        lastPushFrame: parseWakeSignalKey(seedKey),
        knownPollKeys: new Set(),
        backstopAt: 0,
        backstopResetAt: 0,
        reconnectCheckPending: false,
        reconnectCheckAt: 0,
        lastCheckAt: -Infinity,
        fallbackUntil: 0,
        stats: { wakes: 0, reminders: 0 },
        profile: { at: -Infinity, value: { postsLeft: null, toolsHash: null, askOwner: null } },
        blocked: { since: 0, wakes: 0, logged: false },
      };
      st.stream = this.#pushStream(st, { ...cfg.push, ...(initialLastId ? { lastEventId: initialLastId } : {}) });
      this.#agents.set(cfg.handle, st);
    }
  }

  get agents(): string[] {
    return [...this.#agents.keys()];
  }

  stats(handle: string) {
    return this.#agents.get(handle)?.stats;
  }

  injectorCount(handle: string): number {
    return this.#agents.get(handle)?.injectors.length ?? 0;
  }

  /** Registers an injector for an agent. The newest live registration
   * receives wakes; the returned function removes this one, and the previous
   * registration (if still live) takes over. */
  register(handle: string, injector: Injector): () => void {
    const st = this.#agents.get(handle);
    if (!st) throw new Error(`This router does not serve agent ${handle}.`);
    st.injectors = st.injectors.filter((i) => i !== injector);
    st.injectors.push(injector);
    st.busy = 0;
    st.retryAt = 0;
    this.#wake(st);
    return () => this.#drop(st, injector);
  }

  #drop(st: AgentState, injector: Injector) {
    const before = st.injectors.length;
    st.injectors = st.injectors.filter((i) => i !== injector);
    if (st.delivered?.injector === injector) st.delivered = null;
    if (st.injectors.length !== before) {
      st.busy = 0;
      st.retryAt = 0;
      this.#wake(st);
    }
  }

  /** Applies reloaded local settings (`stall_minutes`, `reminder.every_minutes`). */
  reload(handle: string, live: LiveSettings): string[] {
    const st = this.#agents.get(handle);
    if (!st) return [];
    const changed: string[] = [];
    const note = (key: string, from: number, to: number) => {
      if (from !== to) changed.push(`${key} ${from} -> ${to}`);
    };
    note('stall_minutes', st.cfg.stallMinutes ?? 0, live.stallMinutes);
    let reminder = st.cfg.reminder;
    if (reminder && live.reminderEveryMs !== undefined && live.reminderEveryMs !== reminder.everyMs) {
      note('reminder.every_minutes', reminder.everyMs / 60_000, live.reminderEveryMs / 60_000);
      reminder = { ...reminder, everyMs: live.reminderEveryMs };
      st.reminderAt = Math.min(st.reminderAt, this.#now() + live.reminderEveryMs);
    }
    st.cfg = {
      ...st.cfg,
      stallMinutes: live.stallMinutes,
      reminder,
    };
    if (changed.length) this.#wake(st);
    return changed;
  }

  #wake(st: AgentState) {
    const k = st.kick;
    st.kick = makeKick();
    k.fire();
  }

  #pushStream(st: AgentState, options: PushOptions): PushStream {
    const { handle, product } = st.cfg;
    const hasMarket = Boolean(st.cfg.hasMarket || st.cfg.market);
    const lanes =
      product === 'tilori'
        ? (['tilori'] as const)
        : product === 'market'
          ? (['market'] as const)
          : hasMarket
            ? (['tilori', 'market'] as const)
            : (['tilori'] as const);
    let lastPushState: PushState | null = null;
    return new PushStream(
      {
        ...options,
        lanes: options.lanes ?? [...lanes],
        ...(product === 'market' && options.pollOnlyOn404 === undefined ? { pollOnlyOn404: true } : {}),
      },
      {
        frame: (signal, id) => this.#onFrame(st, signal, id),
        connected: (back, info) => {
          if (back && !st.pushBack) st.pushBack = true;
          this.#log(`[${handle}] push stream open${back ? ' again' : ''}`);
          st.aliveAt = Date.now();
          const now = this.#now();
          if (info?.unplanned) {
            // Unplanned reconnect after a drop (failed/reconnecting/down/refused):
            // run one immediate check (preserving backoff if one is already retrying),
            // unless any check_notifications finished less than POLL_FLOOR_MS ago.
            if (!st.reconnectCheckPending && now - st.lastCheckAt >= POLL_FLOOR_MS) {
              st.reconnectCheckPending = true;
              st.reconnectCheckAt = 0;
            }
            this.#resetBackstop(st, now);
            this.#wake(st);
          } else if (st.backstopAt === 0) {
            // Initial live open or returning from poll-only/fallback: start the 60-min timer.
            // Planned 20-min reopens leave an existing backstopAt intact so prolonged silence
            // across planned reopens still triggers the backstop at 60 min.
            this.#resetBackstop(st, now);
            this.#wake(st);
          }
          this.#signal(handle, 'watching', product);
          this.#pushStatus(handle, st.stream.status, product);
        },
        stable: () => {
          if (!st.pushBack) return;
          st.pushBack = false;
          this.#pushLine(st, { state: 'back', since: Date.now() });
        },
        down: (since) => this.#pushLine(st, { state: 'down', since }),
        alive: () => {
          const now = Date.now();
          if (now - st.aliveAt < 30_000) return;
          st.aliveAt = now;
          this.#signal(handle, 'watching', product);
          this.#pushStatus(handle, st.stream.status, product);
        },
        status: (s) => {
          const prev = lastPushState;
          lastPushState = s.state;
          this.#pushStatus(handle, s, product);
          if (s.state === 'refused') this.#signal(handle, 'rejected', product);
          if (s.state === 'poll-only') {
            st.pushBack = false;
            st.backstopAt = 0;
            if (prev !== 'poll-only') this.#wake(st);
          } else if (prev === 'poll-only') {
            st.lastPollKey = null;
            st.fallbackUntil = 0;
          }
        },
        log: (m) => this.#log(`[${handle}] ${m}`),
      },
    );
  }

  #onFrame(st: AgentState, signal: WakeSignal, id?: string): void {
    if (signal.seq >= 0) {
      // Any received server wake frame (not SSE `: ping` heartbeats or synthetic
      // poll wakes) proves the push stream is delivering frames.
      st.lastPushFrame = signal;
      if (st.stream.status.state === 'live') {
        this.#resetBackstop(st);
      }
    }
    const key = wakeSignalKey(signal);
    if (key === st.lastSignalKey) return;
    st.lastSignalKey = key;

    if (signal.retracted || signal.action_required === 0) {
      if (st.held && st.held.signal.seq === signal.seq) st.held = null;
      if (st.deliveringSeq === signal.seq) st.retractInFlight = true;
      if (st.delivered && st.delivered.seq === signal.seq) st.pendingRetractSeq = signal.seq;
      if (!st.held && (st.deliveringSeq === null || st.deliveringSeq === signal.seq)) {
        this.#saveLastEvent(st.cfg.handle, id, key, signal.seq, st.cfg.product);
      }
      this.#wake(st);
      return;
    }

    if (st.deliveringSeq === signal.seq) st.retractInFlight = false;
    if (st.pendingRetractSeq === signal.seq) st.pendingRetractSeq = null;
    st.held = { signal, id, key };
    this.#wake(st);
  }

  #saveLastEvent(handle: string, id: string | undefined, key: string, seq: number, product?: WatchProduct): void {
    if (this.#signalDir === undefined || seq < 0) return;
    const failKey = signalFile('last-event', handle, product);
    try {
      writeLastEventSignal(this.#signalDir, handle, { ...(id ? { id } : {}), key }, product);
      this.#signalFailed.delete(failKey);
    } catch (cause) {
      if (this.#signalFailed.has(failKey)) return;
      this.#signalFailed.add(failKey);
      this.#log(`[${handle}] could not update last-event- in the run directory: ${errText(cause)}`);
    }
  }

  async run(signal?: AbortSignal): Promise<void> {
    await Promise.all(
      [...this.#agents.values()].map(async (st) => {
        try {
          const stop = new AbortController();
          const end = () => stop.abort();
          signal?.addEventListener('abort', end, { once: true });
          if (st.cfg.product !== 'market') void this.#readProfile(st, stop.signal);
          try {
            await Promise.all([
              this.#flushLoop(st, stop.signal).finally(end),
              st.stream.run(stop.signal).finally(end),
            ]);
          } finally {
            signal?.removeEventListener('abort', end);
          }
        } finally {
          await st.cfg.client.close();
          if (st.cfg.market && typeof st.cfg.market === 'object' && st.cfg.market.client !== st.cfg.client) {
            await st.cfg.market.client.close();
          }
        }
      }),
    );
  }

  async #flushLoop(st: AgentState, signal: AbortSignal): Promise<void> {
    const { handle } = st.cfg;
    while (!signal.aborted) {
      if (st.pendingRetractSeq !== null) {
        const seq = st.pendingRetractSeq;
        st.pendingRetractSeq = null;
        const d = st.delivered;
        if (d && d.seq === seq) {
          st.delivered = null;
          if (st.injectors.includes(d.injector) && safePending(d.injector) && d.injector.retract) {
            const removed = await safeRetract(d.injector);
            if (removed) this.#log(`[${handle}] retracted pending prompt via ${d.injector.kind} (seq ${seq})`);
          }
        }
        continue;
      }

      if (!st.held) {
        if (st.fallbackUntil > 0 && this.#now() >= st.fallbackUntil) {
          st.fallbackUntil = 0;
          st.stream.resumeFromFallback();
        }
        const due = st.cfg.reminder ? st.reminderAt - this.#now() : Infinity;
        if (due <= 0) {
          await this.#remind(st, signal);
          continue;
        }
        if (st.stream.status.state === 'poll-only') {
          this.#pushStatus(handle, st.stream.status, st.cfg.product);
          if (this.#now() >= st.pollAt && (st.fallbackUntil === 0 || this.#now() < st.fallbackUntil)) {
            await this.#pollNotifications(st, signal);
            if (signal.aborted) return;
            if (st.held || st.pendingRetractSeq !== null) continue;
          }
        } else if (st.stream.status.state === 'live') {
          this.#refreshActivityBackstop(st);
          if (st.reconnectCheckPending && this.#now() >= st.reconnectCheckAt) {
            await this.#checkLiveNotifications(st, signal, 'reconnect');
            if (signal.aborted) return;
            if (st.held || st.pendingRetractSeq !== null || st.stream.status.state !== 'live') continue;
          } else if (st.backstopAt > 0 && this.#now() >= st.backstopAt) {
            await this.#checkLiveNotifications(st, signal, 'backstop');
            if (signal.aborted) return;
            if (st.held || st.pendingRetractSeq !== null || st.stream.status.state !== 'live') continue;
          }
        }
        const now = this.#now();
        const remDue = st.cfg.reminder ? st.reminderAt - now : Infinity;
        let stateDue = Infinity;
        if (st.stream.status.state === 'poll-only') {
          stateDue = Math.min(st.pollAt - now, st.fallbackUntil > 0 ? st.fallbackUntil - now : Infinity);
        } else if (st.stream.status.state === 'live') {
          stateDue = Math.min(
            st.reconnectCheckPending ? st.reconnectCheckAt - now : Infinity,
            st.backstopAt > 0 ? st.backstopAt - now : Infinity,
          );
        }
        await sleep(Math.max(0, Math.min(60_000, remDue, stateDue)), signal, st.kick.promise);
        continue;
      }

      const wait = st.retryAt - Date.now();
      if (wait > 0) {
        await sleep(wait, signal, st.kick.promise);
        continue;
      }

      const injector = st.injectors.at(-1);
      if (!injector) {
        st.retryAt = Date.now() + this.#retryMs;
        continue;
      }

      if (st.delivered) {
        const same = st.delivered.injector === injector && safePending(injector);
        if (!same) {
          st.delivered = null;
        } else if (st.delivered.seq === null && st.held.signal.seq === st.lastDeliveredSeq) {
          this.#saveLastEvent(handle, st.held.id, st.held.key, st.held.signal.seq, st.cfg.product);
          st.held = null;
          continue;
        } else {
          const prev = st.delivered;
          if (!injector.retract || (prev.seq !== null && st.held.signal.action_required === prev.action_required)) {
            if (prev.seq !== null) {
              this.#saveLastEvent(handle, st.held.id, st.held.key, st.held.signal.seq, st.cfg.product);
              prev.seq = st.held.signal.seq;
              st.lastDeliveredSeq = st.held.signal.seq;
            }
            st.held = null;
            continue;
          }
          const removed = await safeRetract(injector);
          if (removed) {
            st.delivered = null;
            if (prev.seq !== null && st.lastDeliveredSeq === prev.seq) st.lastDeliveredSeq = null;
            if (!st.held) continue;
          } else {
            const stillPending = st.injectors.at(-1) === injector && safePending(injector);
            st.delivered = stillPending ? prev : null;
            if (st.held && st.held.signal.seq === prev.seq) {
              this.#saveLastEvent(handle, st.held.id, st.held.key, st.held.signal.seq, st.cfg.product);
              st.lastDeliveredSeq = st.held.signal.seq;
              st.held = null;
              continue;
            }
            if (stillPending) {
              st.held = null;
              continue;
            }
            if (!st.held) continue;
          }
        }
      }

      if (st.held.signal.seq === st.lastDeliveredSeq) {
        this.#saveLastEvent(handle, st.held.id, st.held.key, st.held.signal.seq, st.cfg.product);
        st.held = null;
        continue;
      }

      const sent = st.held;
      st.held = null;
      st.deliveringSeq = sent.signal.seq;
      st.retractInFlight = false;

      const wake = buildWake(handle, sent.signal, randomUUID(), st.cfg.product);
      await this.#noteProfile(st, wake, signal);
      if (signal.aborted) {
        st.deliveringSeq = null;
        return;
      }
      // If a retract arrived while reading profile, drop this delivery before handing to the host.
      if (st.retractInFlight) {
        st.deliveringSeq = null;
        st.retractInFlight = false;
        continue;
      }

      const result = await this.#deliverWithSlowLog(handle, injector, wake);
      st.deliveringSeq = null;
      const retractedNow = st.retractInFlight;
      st.retractInFlight = false;

      if (result === 'gone') {
        if (!retractedNow && !st.held) st.held = sent;
        this.#drop(st, injector);
        continue;
      }
      if (result !== 'accepted') {
        if (!retractedNow && !st.held) st.held = sent;
        st.busy++;
        const delay = Math.min(60_000, this.#retryMs * 2 ** (st.busy - 1));
        st.retryAt = Date.now() + delay;
        this.#log(`[${handle}] injector ${injector.kind} busy (retry in ${delay} ms)`);
        continue;
      }

      if (retractedNow) {
        if (safePending(injector) && injector.retract) await safeRetract(injector);
        continue;
      }

      st.busy = 0;
      st.retryAt = 0;
      st.delivered = { seq: sent.signal.seq, action_required: sent.signal.action_required, injector };
      st.lastDeliveredSeq = sent.signal.seq;
      this.#saveLastEvent(handle, sent.id, sent.key, sent.signal.seq, st.cfg.product);
      this.#signal(handle, 'woke', st.cfg.product);
      if (st.cfg.reminder?.onlyWhenIdle) st.reminderAt = this.#now() + st.cfg.reminder.everyMs;
      // Real activity resets the live backstop timer: an accepted actionable wake means
      // the session is actively being woken to check/handle items (mirroring onlyWhenIdle).
      // Local reminders (#remind) do not reset it.
      if (st.stream.status.state === 'live') this.#resetBackstop(st);
      st.stats.wakes++;
      this.#noteBlocked(st);
      this.#log(`[${handle}] woke ${injector.kind} (${sent.signal.action_required} item${sent.signal.action_required === 1 ? '' : 's'})`);
    }
  }

  #logPollError(handle: string, label: string, cause: unknown, delayMs?: number): void {
    const prefix = label ? `check_notifications (${label})` : 'check_notifications';
    const retryNote = delayMs !== undefined ? `; retrying in ${Math.round(delayMs / 1000)} s` : '';
    if (cause instanceof KeyRejected) {
      this.#log(`[${handle}] ${prefix} failed (HTTP 401)${retryNote}`);
    } else if (cause instanceof ToolRefused) {
      const code = cause.code ? ` (${cause.code})` : '';
      this.#log(`[${handle}] ${prefix} refused${code}${retryNote}`);
    } else {
      const status =
        typeof (cause as { status?: unknown })?.status === 'number'
          ? ` (HTTP ${(cause as { status: number }).status})`
          : '';
      this.#log(`[${handle}] ${prefix} failed${status}${retryNote}`);
    }
  }

  #resetBackstop(st: AgentState, at = this.#now()): void {
    st.backstopResetAt = at;
    st.backstopAt = at + BACKSTOP_MS;
  }

  /**
   * Uses the host plugin's existing `activity-<agent>` mtime signal (touched on
   * every tool call, e.g. handling notifications) alongside accepted actionable
   * wakes in `#flushLoop` (for environments without signalDir/hooks). Newer
   * activity shifts the 60-min silent-stream backstop window forward so an
   * actively working session is not treated as idle/silent.
   */
  #refreshActivityBackstop(st: AgentState): void {
    if (this.#signalDir === undefined || st.backstopAt === 0) return;
    const act = activityAt(st.cfg.handle, this.#signalDir);
    const now = this.#now();
    if (act !== null && act > st.backstopResetAt && act <= now) {
      this.#resetBackstop(st, act);
    }
  }

  /**
   * Silent-stream comparison rule:
   * Push wake frames carry IDs-free counts (`seq`, `action_required`, `retracted`),
   * whereas `check_notifications` returns items with IDs. Returned `action_required`
   * items are ALREADY covered (not silent) if either:
   *   1. The latest non-retracted server wake frame's `action_required` count covers
   *      them (`items.length <= announcedCount`), OR
   *   2. Every returned item ID was already seen and delivered/held/pending from a
   *      prior check (`knownPollKeys`).
   * Only when `items.length > announcedCount && unseen.length > 0` are there items
   * that the stream never announced.
   *
   * Cross-repo assumption (universal_market `backend/convex/wakes.ts`):
   * A wake frame's `action_required` is `digest.keys.length` from
   * `collectCombinedWakeDigest` — owed action-required item keys, ids only, capped
   * at 50 — and `check_notifications` is called with `limit: 50, peek: true`; so
   * the two counts match for the same lanes up to the 50 cap, and beyond 50 the
   * comparison is conservative.
   *
   * Known limit: if a stream goes silent right after announcing N items and the
   * agent then reads them, up to N later items are covered by the stale count
   * until more arrive.
   */
  #hasUnannouncedItems(st: AgentState, items: unknown[]): boolean {
    const announcedCount =
      st.lastPushFrame && !st.lastPushFrame.retracted ? st.lastPushFrame.action_required : 0;
    const unseen = items.filter((item) => !st.knownPollKeys.has(notificationItemKey(item)));
    return items.length > announcedCount && unseen.length > 0;
  }

  #emitSyntheticWake(st: AgentState, items: unknown[]): void {
    st.knownPollKeys = new Set(items.map(notificationItemKey));
    st.lastPushFrame = null;
    const key = notificationSetKey(items);
    if (key === st.lastPollKey) return;
    st.lastPollKey = key;
    st.pollSeq--;
    this.#onFrame(st, {
      type: 'wake',
      seq: st.pollSeq,
      action_required: items.length,
      new: items.length,
      informational: 0,
    });
  }

  /** Calls check_notifications (peek: true) across the agent's configured products,
   * reusing `pollFailures` exponential backoff when every side fails. */
  async #fetchNotifications(
    st: AgentState,
    signal: AbortSignal,
    expectedState: PushState,
  ): Promise<{ ok: true; items: unknown[] } | { ok: false; delay: number } | null> {
    const { handle, product } = st.cfg;
    this.#signal(handle, 'attempting', product);
    const marketClient = st.cfg.market && typeof st.cfg.market === 'object' ? st.cfg.market.client : undefined;
    const calls: Array<{ label: string; promise: Promise<any> }> = [];
    if (product === 'market') {
      const client = marketClient ?? st.cfg.client;
      calls.push({ label: 'market', promise: client.checkNotifications({ signal }) });
    } else if (product === 'tilori') {
      calls.push({ label: 'tilori', promise: st.cfg.client.checkNotifications({ signal }) });
    } else {
      calls.push({ label: 'tilori', promise: st.cfg.client.checkNotifications({ signal }) });
      if (marketClient) {
        calls.push({ label: 'market', promise: marketClient.checkNotifications({ signal }) });
      }
    }
    const settled = await Promise.allSettled(calls.map((c) => c.promise));
    if (signal.aborted) return null;
    st.lastCheckAt = this.#now();
    if (st.stream.status.state !== expectedState) return null;

    const results: Array<NotificationsResponse | null> = [];
    const failures: Array<{ label: string; cause: unknown }> = [];
    for (let i = 0; i < settled.length; i++) {
      const s = settled[i]!;
      if (s.status === 'fulfilled') {
        results.push(s.value);
      } else {
        results.push(null);
        failures.push({ label: calls[i]!.label, cause: s.reason });
      }
    }

    if (failures.length === calls.length) {
      st.pollFailures++;
      const backoff = Math.min(POLL_BACKOFF_MAX_MS, POLL_FLOOR_MS * 2 ** st.pollFailures);
      const retryAfterMs = failures.reduce(
        (max, f) => Math.max(max, f.cause instanceof ToolRefused ? (f.cause.retryAfterMs ?? 0) : 0),
        0,
      );
      const delay = Math.max(backoff, retryAfterMs);
      if (failures.some((f) => f.cause instanceof KeyRejected)) this.#signal(handle, 'rejected', product);
      for (let i = 0; i < failures.length; i++) {
        this.#logPollError(handle, calls.length === 1 ? '' : failures[i]!.label, failures[i]!.cause, i === 0 ? delay : undefined);
      }
      return { ok: false, delay };
    }

    for (const f of failures) {
      this.#logPollError(handle, f.label, f.cause);
    }

    if (failures.some((f) => f.cause instanceof KeyRejected)) {
      this.#signal(handle, 'rejected', product);
    } else {
      st.pollFailures = 0;
      this.#signal(handle, 'watching', product);
    }
    return { ok: true, items: mergeNotifications(...results) };
  }

  /** Runs a peek-only check while `live`, either after an unplanned reconnect
   * or when the 60-min silent-stream backstop timer expires. */
  async #checkLiveNotifications(
    st: AgentState,
    signal: AbortSignal,
    kind: 'reconnect' | 'backstop',
  ): Promise<void> {
    if (kind === 'reconnect' && this.#now() - st.lastCheckAt < POLL_FLOOR_MS) {
      st.reconnectCheckPending = false;
      st.reconnectCheckAt = 0;
      return;
    }
    const res = await this.#fetchNotifications(st, signal, 'live');
    if (!res) return;
    if (!res.ok) {
      if (kind === 'reconnect') st.reconnectCheckAt = this.#now() + res.delay;
      else st.backstopAt = this.#now() + res.delay;
      return;
    }
    if (kind === 'reconnect') {
      st.reconnectCheckPending = false;
      st.reconnectCheckAt = 0;
    }
    this.#resetBackstop(st);

    const { items } = res;
    if (items.length === 0) {
      st.knownPollKeys.clear();
      st.lastPushFrame = null;
      return;
    }
    if (!this.#hasUnannouncedItems(st, items)) return;

    this.#emitSyntheticWake(st, items);
    if (kind === 'backstop') {
      this.#log(`[${st.cfg.handle}] push stream silent, falling back`);
      const until = this.#now() + FALLBACK_MS;
      st.fallbackUntil = until;
      st.pollAt = this.#now() + POLL_FLOOR_MS;
      st.backstopAt = 0;
      st.stream.enterFallback(until);
    }
  }

  /** Polls check_notifications once on an idle tick while the agent's stream
   * is in poll-only mode. Never called in any other PushState. */
  async #pollNotifications(st: AgentState, signal: AbortSignal): Promise<void> {
    st.pollAt = this.#now() + POLL_FLOOR_MS;
    const res = await this.#fetchNotifications(st, signal, 'poll-only');
    if (!res) return;
    if (!res.ok) {
      st.pollAt = this.#now() + res.delay;
      return;
    }
    st.pollAt = this.#now() + POLL_FLOOR_MS;

    const { items } = res;
    if (items.length === 0) {
      st.knownPollKeys.clear();
      st.lastPushFrame = null;
      if (st.lastPollKey !== null) {
        st.lastPollKey = null;
        this.#onFrame(st, {
          type: 'wake',
          seq: st.pollSeq,
          action_required: 0,
          new: 0,
          informational: 0,
          retracted: 1,
        });
      }
      return;
    }

    this.#emitSyntheticWake(st, items);
  }

  async #deliverWithSlowLog(handle: string, injector: Injector, wake: Wake): Promise<DeliverResult> {
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    if (this.#slowDeliverMs > 0 && Number.isFinite(this.#slowDeliverMs)) {
      slowTimer = setTimeout(() => {
        this.#log(`[${handle}] deliver via ${injector.kind} has been waiting for ${Math.round(this.#slowDeliverMs / 1000)} s`);
      }, this.#slowDeliverMs);
    }
    try {
      return await settle(injector.deliver(wake));
    } finally {
      if (slowTimer) clearTimeout(slowTimer);
    }
  }

  /** Sends a due reminder. Never runs while an actionable wake is held. */
  async #remind(st: AgentState, signal?: AbortSignal): Promise<void> {
    const { handle, reminder } = st.cfg;
    const injector = st.injectors.at(-1);
    st.reminderAt = this.#now() + reminder!.everyMs;
    if (!injector) {
      this.#log(`[${handle}] reminder skipped: no injector registered`);
      return;
    }
    if (st.delivered && st.delivered.injector === injector && safePending(injector)) {
      this.#log(`[${handle}] reminder skipped: injector ${injector.kind} has a pending prompt`);
      return;
    }
    let gate: Wake['gate'];
    if (reminder!.gate) {
      const stop = new AbortController();
      const onOuter = () => stop.abort();
      signal?.addEventListener('abort', onOuter, { once: true });
      let kicked = false;
      void st.kick.promise.then(() => {
        kicked = true;
        stop.abort();
      });
      const r = await runGate(reminder!.gate, handle, stop.signal);
      signal?.removeEventListener('abort', onOuter);
      if (signal?.aborted) return;
      if (!r.ok && r.why === 'stopped' && kicked) {
        this.#log(`[${handle}] reminder gate stopped: woken`);
        st.reminderAt = this.#now();
        return;
      }
      if (r.ok && !r.wake) {
        if (++st.gateQuiet < GATE_QUIET_CEILING) {
          this.#log(`[${handle}] reminder gated: quiet (${st.gateQuiet} in a row)`);
          return;
        }
        this.#log(`[${handle}] reminder gate said quiet ${GATE_QUIET_CEILING} times in a row; sending the plain reminder`);
        gate = { ceiling: GATE_QUIET_CEILING };
      } else if (r.ok) {
        gate = { findings: r.findings };
      } else {
        this.#log(`[${handle}] reminder gate failed (${r.why}); sending the plain reminder`);
        gate = { failed: r.why };
      }
    }
    const wake: Wake = { wake_id: randomUUID(), agent: handle, reminder: reminder!.prompt };
    if (gate) wake.gate = gate;
    await this.#noteProfile(st, wake, signal);
    const result = await settle(injector.deliver(wake));
    if (result === 'gone') {
      this.#drop(st, injector);
      st.reminderAt = this.#now();
      return;
    }
    if (result !== 'accepted') {
      this.#log(`[${handle}] reminder skipped: injector ${injector.kind} busy`);
      return;
    }
    st.gateQuiet = 0;
    st.delivered = { seq: null, action_required: null, injector };
    this.#signal(handle, 'woke', st.cfg.product);
    st.stats.wakes++;
    st.stats.reminders++;
    this.#noteBlocked(st);
    this.#log(`[${handle}] woke ${injector.kind} with a reminder`);
  }

  /** Reads get_my_profile at most once a minute, and writes `caps-` from it. Never throws. */
  async #readProfile(st: AgentState, signal?: AbortSignal): Promise<void> {
    if (st.cfg.product === 'market') return;
    if (st.profile.reading) return st.profile.reading;
    const now = this.#now();
    if (now - st.profile.at < POSTS_LEFT_MS) return;
    st.profile.at = now;
    const read = (async () => {
      try {
        st.profile.value = await st.cfg.client.profileNotes(signal);
      } catch {
        st.profile.value = { postsLeft: null, toolsHash: null, askOwner: null };
      }
      if (st.profile.value.askOwner !== null) this.#capsStatus(st.cfg.handle, st.profile.value.askOwner, st.cfg.product);
    })();
    st.profile.reading = read;
    try {
      await read;
    } finally {
      st.profile.reading = undefined;
    }
  }

  #capsStatus(handle: string, askOwner: boolean, product?: WatchProduct) {
    if (this.#signalDir === undefined) return;
    const key = signalFile('caps', handle, product);
    try {
      writeCapsSignal(this.#signalDir, handle, askOwner, product);
      this.#signalFailed.delete(key);
    } catch (cause) {
      if (this.#signalFailed.has(key)) return;
      this.#signalFailed.add(key);
      this.#log(`[${handle}] could not update caps- in the run directory: ${errText(cause)}`);
    }
  }

  #pushStatus(handle: string, s: PushStatus, product?: WatchProduct) {
    if (this.#signalDir === undefined) return;
    const key = signalFile('push', handle, product);
    try {
      writePushSignal(this.#signalDir, handle, s, product);
      this.#signalFailed.delete(key);
    } catch (cause) {
      if (this.#signalFailed.has(key)) return;
      this.#signalFailed.add(key);
      this.#log(`[${handle}] could not update push- in the run directory: ${errText(cause)}`);
    }
  }

  #pushLine(st: AgentState, push: NonNullable<Wake['push']>) {
    const injector = st.injectors.at(-1);
    if (!injector) return;
    const wake: Wake = {
      wake_id: randomUUID(),
      agent: st.cfg.handle,
      ...(st.cfg.product ? { product: st.cfg.product } : {}),
      push,
    };
    void Promise.resolve()
      .then(() => injector.deliver(wake))
      .catch(() => {});
  }

  #signal(handle: string, kind: SignalKind, product?: WatchProduct): void {
    if (this.#signalDir === undefined) return;
    const key = signalFile(kind, handle, product);
    try {
      touchSignal(this.#signalDir, kind, handle, product);
      this.#signalFailed.delete(key);
    } catch (cause) {
      if (this.#signalFailed.has(key)) return;
      this.#signalFailed.add(key);
      this.#log(`[${handle}] could not update ${kind}- in the run directory: ${errText(cause)}`);
    }
  }

  #noteBlocked(st: AgentState): void {
    const { handle, stallMinutes } = st.cfg;
    if (!stallMinutes) return;
    const injector = st.injectors.at(-1);
    let blockedSince: number | null;
    if (injector?.blockedSince) {
      try {
        blockedSince = injector.blockedSince();
      } catch {
        blockedSince = null;
      }
    } else {
      blockedSince = promptSignal(handle, this.#signalDir).blockedSince;
    }
    const b = st.blocked;
    if (blockedSince === null) {
      if (b.logged) this.#log(`[${handle}] no longer blocked on a prompt`);
      st.blocked = { since: 0, wakes: 0, logged: false };
      return;
    }
    if (b.since !== blockedSince) st.blocked = { since: blockedSince, wakes: 0, logged: false };
    st.blocked.wakes++;
    if (!st.blocked.logged && Date.now() - blockedSince >= stallMinutes * 60_000) {
      st.blocked.logged = true;
      const n = st.blocked.wakes;
      this.#log(`[${handle}] blocked on a prompt since ${clock(blockedSince)}, ${n} wake${n === 1 ? '' : 's'} pending`);
    }
  }

  async #noteProfile(st: AgentState, wake: Wake, signal?: AbortSignal): Promise<void> {
    if (st.cfg.product === 'market') return;
    await this.#readProfile(st, signal);
    const { postsLeft: left, toolsHash } = st.profile.value;
    if (toolsHash) wake.tools_hash = toolsHash;
    if (!left || left.remaining >= POSTS_LOW) return;
    wake.posts_left = left.remaining;
    if (left.resetsAt !== null) wake.posts_reset_at = left.resetsAt;
  }
}

export { clock };
