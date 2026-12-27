/**
 * Tilori push via the gateway (design: "Tilori push via gateway"). The
 * agent's key mints a single-use stream ticket from Tilori
 * (`POST <mcp>/stream-ticket`, no MCP session), and the ticket opens a plain
 * SSE stream at the `events_url` Tilori names. Each `wake` frame carries
 * counts only (`seq`, `action_required`, `new`, `informational`, and optional
 * `retracted`); the router turns actionable frames into the single fixed wake
 * prompt without calling `poll_events` or `acknowledge_events`.
 *
 * The key goes only to Tilori's own MCP endpoint, never to the gateway: the
 * gateway gets the ticket, in its header, and nothing else. The stream is
 * retried with jittered backoff from 5 s to 5 min; while push is temporarily
 * down, wakes resume when push reconnects (no 60 s fallback polling during
 * an outage). When the server answers `stream-ticket` or the events stream
 * with HTTP 404 `PUSH_GATEWAY_UNAVAILABLE`, the stream enters `poll-only`
 * (re-probing hourly) and the router polls `check_notifications` on its 60 s
 * idle tick instead.
 * One stream carries both lanes: a Market lane's frames are tagged
 * `"resource": "market"`, and the ticket asks for them with `lanes`.
 */

/** The header a ticket travels in; never Authorization, never the URL. */
export const TICKET_HEADER = 'tilori-stream-ticket';
const TICKET = /^tst_[A-Za-z0-9_-]{43}$/;
/** First retry delay and the cap (Don: 5 s up to 5 min). */
export const RETRY_MIN_MS = 5_000;
export const RETRY_MAX_MS = 5 * 60_000;
/** Not live for this long is "down" (one monitor line); shorter gaps, such
 * as the gateway's planned 25-30 min reopen, never show. */
export const DOWN_AFTER_MS = 60_000;
/** A stream that lived this long and then ended was a planned reopen:
 * reconnect at once, without counting a failure. */
export const PLANNED_MS = 20 * 60_000;
/** Refused (key or access): retry slowly, in case access is restored. */
export const REFUSED_RETRY_MS = 5 * 60_000;
/** Server has no push gateway (HTTP 404 PUSH_GATEWAY_UNAVAILABLE): re-probe hourly. */
export const POLL_ONLY_REPROBE_MS = 60 * 60_000;
/** A planned reopen waits at least this long, plus up to PLANNED_JITTER_MS,
 * so a gateway that says `retry: 0` can't make every agent mint at once. */
export const PLANNED_MIN_MS = 1_000;
export const PLANNED_JITTER_MS = 2_000;
/** A stream that ends sooner than this is a failure, whatever it said, so a
 * gateway that opens and closes at once backs off instead of looping. */
export const MIN_LIVED_MS = 30_000;
/** One SSE event larger than this ends the stream (frames are ids only). */
const MAX_EVENT_BYTES = 256 * 1024;

export type PushState = 'connecting' | 'live' | 'reconnecting' | 'down' | 'refused' | 'poll-only';

export interface PushStatus {
  state: PushState;
  /** When this state began (epoch ms); for `down`, when push was lost. */
  since: number;
  /** When the next attempt is due (reconnecting, down, refused, poll-only). */
  next?: number;
  /** Optional reason for `poll-only` (e.g. `'silent'` during silent-stream fallback). */
  reason?: string;
}

export type PushResource = 'tilori' | 'market';

export interface WakeSignal {
  type: 'wake';
  seq: number;
  action_required: number;
  new: number;
  informational: number;
  retracted?: 1;
}

export const FRAME_ID_RE = /^[\x21-\x7e]{1,256}$/;

export function parseFrameId(id: unknown): string | undefined {
  return typeof id === 'string' && FRAME_ID_RE.test(id) ? id : undefined;
}

export function wakeSignalKey(signal: WakeSignal): string {
  return `${signal.seq}:${signal.action_required}:${signal.new}:${signal.informational}:${signal.retracted ?? 0}`;
}

const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

export function parseWakeSignal(raw: unknown): WakeSignal | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.type !== 'wake') return null;
  if (!isNonNegInt(r.seq) || !isNonNegInt(r.action_required) || !isNonNegInt(r.new) || !isNonNegInt(r.informational)) {
    return null;
  }
  if (r.retracted !== undefined && !isNonNegInt(r.retracted)) return null;
  return {
    type: 'wake',
    seq: r.seq,
    action_required: r.action_required,
    new: r.new,
    informational: r.informational,
    ...(r.retracted ? { retracted: 1 as const } : {}),
  };
}

export interface PushHooks {
  /** Called for each valid `event: wake` frame received on the SSE stream. */
  frame(signal: WakeSignal, id?: string): void;
  /** The stream is open. `back` is set when a "down" line was said and no
   * "back" line yet (one is owed once the stream holds, see `stable`).
   * `info.unplanned` is true when reconnecting after a drop (failed,
   * reconnecting, down, or refused), and false on initial open, planned
   * reopens, or returning from poll-only/fallback. */
  connected(back: boolean, info?: { unplanned: boolean }): void;
  /** The stream has lived MIN_LIVED_MS: push holds again. An owed "back"
   * line is said now, never for a stream that drops sooner. */
  stable(): void;
  /** Push has been out long enough to say so (once per outage). */
  down(since: number): void;
  /** The heartbeat or a frame arrived: the stream is still watched. */
  alive(): void;
  status(s: PushStatus): void;
  log(message: string): void;
}

export interface PushOptions {
  /** The agent's Tilori MCP endpoint (the key's URL). */
  endpoint: URL;
  apiKey: string;
  /** Reads the key file again: on a 401 at stream-ticket, a key that was
   * replaced is used and the mint retried once (see TiloriClientOptions). */
  rereadKey?: () => string;
  /** Lanes the ticket asks for. */
  lanes?: PushResource[];
  /** Enter poll-only on any HTTP 404 from stream-ticket (used for Market,
   * where the stream-ticket route may not exist yet). */
  pollOnlyOn404?: boolean;
  /** Seed `Last-Event-ID` across restarts so unchanged signals are not replayed. */
  lastEventId?: string;
  fetch?: typeof fetch;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** Why an attempt ended, which decides the next delay. */
type Ended =
  | { kind: 'planned'; retryMs?: number }
  | { kind: 'failed'; retryMs?: number; why: string }
  | { kind: 'refused'; why: string }
  | { kind: 'poll-only'; reason: string }
  | { kind: 'fallback' };

class Refused extends Error {}
class PollOnly extends Error {
  constructor(readonly reason = 'HTTP 404 PUSH_GATEWAY_UNAVAILABLE') {
    super(reason);
  }
}
class Failed extends Error {
  constructor(
    message: string,
    readonly retryMs?: number,
  ) {
    super(message);
  }
}

/** Only HTTP 404 with JSON `code === "PUSH_GATEWAY_UNAVAILABLE"` means this
 * server has no push gateway; every other 404 stays a normal failure. */
async function isPushGatewayUnavailable(res: Response): Promise<boolean> {
  if (res.status !== 404) return false;
  const unavailable = await res
    .json()
    .then((b: any) => Boolean(b && typeof b === 'object' && !Array.isArray(b) && b.code === 'PUSH_GATEWAY_UNAVAILABLE'))
    .catch(() => false);
  await res.body?.cancel().catch(() => {});
  return unavailable;
}

const retryAfter = (res: Response): number | undefined => {
  const s = Number(res.headers.get('retry-after'));
  return Number.isFinite(s) && s > 0 ? Math.min(s * 1000, RETRY_MAX_MS) : undefined;
};

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });

/** The events URL Tilori named, if it is one the ticket may be sent to:
 * https, or http only when the MCP endpoint itself is loopback http (tests,
 * local development). No credentials or fragment in it. */
export function eventsUrl(raw: unknown, endpoint: URL): URL | null {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;
  const loopback = (u: URL) => ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && endpoint.protocol === 'http:' && loopback(endpoint) && loopback(url)) return url;
  return null;
}

/**
 * One agent's push stream, kept open until `signal` aborts. Never throws;
 * every outcome is a state, a log line or a hook call.
 */
export class PushStream {
  readonly #o: Required<Omit<PushOptions, 'fetch' | 'rereadKey' | 'lanes' | 'lastEventId' | 'pollOnlyOn404'>> & { fetch: typeof fetch };
  readonly #lanes: PushResource[];
  readonly #pollOnlyOn404: boolean;
  readonly #rereadKey?: () => string;
  #status: PushStatus;
  /** When push was last lost (0 while live or before the first open). */
  #lostAt = 0;
  #saidDown = false;
  /** When the current stream opened, and whether it has lived MIN_LIVED_MS. */
  #openedAt = 0;
  #steadied = true;
  #failures = 0;
  #lastEventId: string | undefined;
  #unplannedReconnect = false;
  #attemptCtl: AbortController | null = null;
  #fallbackUntil: number | null = null;
  #fallbackSleepCtl: AbortController | null = null;

  constructor(
    options: PushOptions,
    private readonly hooks: PushHooks,
  ) {
    this.#o = {
      endpoint: options.endpoint,
      apiKey: options.apiKey,
      fetch: options.fetch ?? fetch,
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
      sleep: options.sleep ?? defaultSleep,
    };
    this.#rereadKey = options.rereadKey;
    this.#lanes = options.lanes ?? ['tilori'];
    this.#pollOnlyOn404 = options.pollOnlyOn404 ?? (this.#lanes.length === 1 && this.#lanes[0] === 'market');
    this.#lastEventId = parseFrameId(options.lastEventId);
    this.#status = { state: 'connecting', since: this.#o.now() };
  }

  get status(): PushStatus {
    return this.#status;
  }

  get lastEventId(): string | undefined {
    return this.#lastEventId;
  }

  #set(state: PushState, next?: number, reason?: string) {
    const now = this.#o.now();
    const since =
      state === 'down'
        ? this.#lostAt
        : state === this.#status.state && reason === this.#status.reason
          ? this.#status.since
          : now;
    this.#status = {
      state,
      since,
      ...(next !== undefined ? { next } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
    this.hooks.status(this.#status);
  }

  /** Closes any active stream and pauses push in `poll-only` (`reason: 'silent'`)
   * until `until` (epoch ms) or `resumeFromFallback()` is called. */
  enterFallback(until: number): void {
    this.#fallbackUntil = until;
    this.#attemptCtl?.abort();
  }

  /** Ends an active silent-stream fallback early (e.g. when a router's clock
   * reaches `until`) so `run()` attempts push again right away. */
  resumeFromFallback(): void {
    this.#fallbackUntil = null;
    if (this.#status.state === 'poll-only' && this.#status.reason === 'silent') {
      this.#set('connecting');
    }
    this.#fallbackSleepCtl?.abort();
  }

  /** 5 s doubling to 5 min, each between 80% and 120%. */
  #backoff(): number {
    const base = Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** Math.max(0, this.#failures - 1));
    return Math.min(RETRY_MAX_MS, Math.round(base * (0.8 + 0.4 * this.#o.random())));
  }

  async run(signal: AbortSignal): Promise<void> {
    this.hooks.status(this.#status);
    while (!signal.aborted) {
      const attemptCtl = new AbortController();
      this.#attemptCtl = attemptCtl;
      const onStop = () => attemptCtl.abort();
      signal.addEventListener('abort', onStop, { once: true });
      let ended: Ended;
      try {
        ended = this.#fallbackUntil !== null ? { kind: 'fallback' } : await this.#attempt(attemptCtl.signal, signal);
      } finally {
        signal.removeEventListener('abort', onStop);
        if (this.#attemptCtl === attemptCtl) this.#attemptCtl = null;
      }
      if (signal.aborted) return;
      const now = this.#o.now();
      let wait: number;
      if (ended.kind === 'fallback') {
        const until = this.#fallbackUntil ?? now + 30 * 60_000;
        this.#failures = 0;
        this.#lostAt = 0;
        this.#saidDown = false;
        this.#unplannedReconnect = false;
        this.#set('poll-only', until, 'silent');
        const sleepCtl = new AbortController();
        this.#fallbackSleepCtl = sleepCtl;
        const onSleepStop = () => sleepCtl.abort();
        signal.addEventListener('abort', onSleepStop, { once: true });
        try {
          const remaining = Math.max(0, until - this.#o.now());
          if (remaining > 0 && !sleepCtl.signal.aborted) {
            await this.#o.sleep(remaining, sleepCtl.signal);
          }
        } finally {
          signal.removeEventListener('abort', onSleepStop);
          if (this.#fallbackSleepCtl === sleepCtl) this.#fallbackSleepCtl = null;
          this.#fallbackUntil = null;
        }
        if (!signal.aborted && this.#status.state === 'poll-only' && this.#status.reason === 'silent') {
          this.#set('connecting');
        }
        continue;
      } else if (ended.kind === 'planned') {
        this.#unplannedReconnect = false;
        // The gateway's planned reopen (or a drain): back soon, no line. The
        // floor and jitter spread every agent's mint over a few seconds.
        wait =
          Math.max(PLANNED_MIN_MS, Math.min(ended.retryMs ?? 0, 10_000)) +
          Math.round(PLANNED_JITTER_MS * this.#o.random());
      } else if (ended.kind === 'poll-only') {
        // No push gateway on this server: not an outage, never say down/back,
        // clear any prior outage state, and re-probe hourly.
        this.#failures = 0;
        this.#lostAt = 0;
        this.#saidDown = false;
        this.#unplannedReconnect = false;
        wait = POLL_ONLY_REPROBE_MS;
        if (this.#status.state !== 'poll-only') {
          this.hooks.log(`push unavailable on this server (${ended.reason}); re-probing in 60 min`);
        }
        this.#set('poll-only', now + wait);
      } else {
        this.#unplannedReconnect = true;
        if (!this.#lostAt) this.#lostAt = now;
        if (ended.kind === 'refused') {
          this.#failures = 0;
          wait = REFUSED_RETRY_MS;
          this.hooks.log(`push refused: ${ended.why}; retrying in ${Math.round(wait / 60_000)} min`);
        } else {
          this.#failures++;
          wait = Math.max(this.#backoff(), ended.retryMs ?? 0);
          this.hooks.log(`push unavailable (${ended.why}); retrying in ${Math.round(wait / 1000)} s`);
        }
        const lostFor = now - this.#lostAt;
        if (ended.kind === 'refused') this.#set('refused', now + wait);
        else if (lostFor >= DOWN_AFTER_MS || this.#saidDown) this.#set('down', now + wait);
        else this.#set('reconnecting', now + wait);
        this.#maybeDown(now);
        // Re-check for "down" while waiting a long time.
        if (!this.#saidDown && ended.kind !== 'refused' && lostFor + wait > DOWN_AFTER_MS) {
          const untilDown = Math.max(0, DOWN_AFTER_MS - lostFor);
          await this.#o.sleep(untilDown, signal);
          if (signal.aborted) return;
          this.#set('down', now + wait);
          this.#maybeDown(this.#o.now());
          wait -= untilDown;
        }
      }
      if (wait > 0) await this.#o.sleep(wait, signal);
    }
  }

  #maybeDown(now: number) {
    if (this.#saidDown || !this.#lostAt || now - this.#lostAt < DOWN_AFTER_MS) return;
    if (this.#status.state === 'refused') return;
    this.#saidDown = true;
    this.hooks.down(this.#lostAt);
  }

  /** Mints a ticket, opens the stream and reads it until it ends. */
  async #attempt(signal: AbortSignal, outerSignal: AbortSignal): Promise<Ended> {
    let res: Response;
    try {
      const { ticket, url } = await this.#mint(signal);
      const headers: Record<string, string> = {
        accept: 'text/event-stream',
        [TICKET_HEADER]: ticket,
      };
      if (this.#lastEventId) headers['Last-Event-ID'] = this.#lastEventId;
      res = await this.#o.fetch(url, {
        headers,
        redirect: 'manual',
        signal,
      });
      if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
        await res.body?.cancel().catch(() => {});
        throw new Failed(`gateway redirect (${res.status || 'opaque'})`);
      }
    } catch (cause) {
      if (this.#fallbackUntil !== null && !outerSignal.aborted) return { kind: 'fallback' };
      if (cause instanceof PollOnly) return { kind: 'poll-only', reason: cause.reason };
      if (cause instanceof Refused) return { kind: 'refused', why: cause.message };
      if (cause instanceof Failed) return { kind: 'failed', why: cause.message, retryMs: cause.retryMs };
      return { kind: 'failed', why: outerSignal.aborted ? 'stopped' : 'network error' };
    }
    if (res.status === 403) {
      const code = await res
        .json()
        .then((b: any) => (typeof b?.code === 'string' ? b.code : ''))
        .catch(() => '');
      await res.body?.cancel().catch(() => {});
      // An expired or used ticket just needs a new one; a refused one means
      // the key or its access.
      return code === 'TICKET_REFUSED'
        ? { kind: 'refused', why: 'the gateway refused the key’s ticket' }
        : { kind: 'failed', why: `gateway 403 ${code || 'refused'}` };
    }
    if (res.status === 404 && (await isPushGatewayUnavailable(res))) {
      return { kind: 'poll-only', reason: 'HTTP 404 PUSH_GATEWAY_UNAVAILABLE' };
    }
    if (res.status !== 200 || !(res.headers.get('content-type') ?? '').includes('text/event-stream')) {
      await res.body?.cancel().catch(() => {});
      return { kind: 'failed', why: `gateway ${res.status}`, retryMs: retryAfter(res) };
    }
    const opened = this.#o.now();
    const back = this.#saidDown;
    const unplanned = this.#unplannedReconnect;
    this.#unplannedReconnect = false;
    // The failure count, the outage start and "down" are cleared only once
    // the stream has lived MIN_LIVED_MS (#steady), so streams that open and
    // end at once keep backing off, and an outage spans them: one "down"
    // line, and "back" only when push holds.
    this.#openedAt = opened;
    this.#steadied = false;
    this.#set('live');
    this.hooks.connected(back, { unplanned });
    this.hooks.alive();
    let retryMs: number | undefined;
    let broke = false;
    try {
      retryMs = await this.#read(res, signal);
    } catch {
      broke = true;
    }
    if (this.#fallbackUntil !== null && !outerSignal.aborted) return { kind: 'fallback' };
    if (outerSignal.aborted) return { kind: 'planned' };
    const lived = this.#o.now() - opened;
    this.#steady();
    if (broke) return { kind: 'failed', why: 'stream broke' };
    if (lived < MIN_LIVED_MS) return { kind: 'failed', why: `stream ended after ${Math.round(lived / 1000)} s`, retryMs };
    // A drain sends a short retry hint; a stream that lived its lifetime
    // closes on its own. Both reconnect at once, with no state change.
    if (lived >= PLANNED_MS || (retryMs !== undefined && retryMs <= 10_000))
      return { kind: 'planned', retryMs };
    return { kind: 'failed', why: 'stream closed early' };
  }

  /** After a 401: the key file's key, if it differs from the one in use. */
  #newKey(): string | null {
    if (!this.#rereadKey) return null;
    try {
      const key = this.#rereadKey();
      return key && key !== this.#o.apiKey ? key : null;
    } catch {
      return null;
    }
  }

  async #mint(signal: AbortSignal): Promise<{ ticket: string; url: URL }> {
    const at = new URL(this.#o.endpoint.pathname.replace(/\/+$/, '') + '/stream-ticket', this.#o.endpoint);
    let res: Response;
    for (let retried = false; ; retried = true) {
      try {
        res = await this.#o.fetch(at, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${this.#o.apiKey}`,
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify({ lanes: this.#lanes, frames: 'wake' }),
          // A redirect must not carry the key anywhere else.
          redirect: 'manual',
          signal,
        });
        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
          await res.body?.cancel().catch(() => {});
          throw new Failed(`Tilori redirect (${res.status || 'opaque'}) on stream-ticket`);
        }
      } catch (cause) {
        if (cause instanceof Failed) throw cause;
        throw new Failed('Tilori unreachable');
      }
      // A revoked key: if the key file holds a new one, mint with it once.
      // 403 is the access gate, which a new key doesn't change.
      const key = !retried && res.status === 401 ? this.#newKey() : null;
      if (!key) break;
      await res.body?.cancel().catch(() => {});
      // PushStream logs only fixed text and status codes, so it keeps no
      // redaction set. If it ever logs response or error text, redact
      // every key it has held, the old one included, as the client does
      // (Bastion eacccffa).
      this.#o.apiKey = key;
      this.hooks.log('push: the key was refused; the key file holds a new key, so it is used from now on');
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel().catch(() => {});
      throw new Refused(`Tilori ${res.status} on stream-ticket`);
    }
    if (res.status === 404) {
      if (await isPushGatewayUnavailable(res)) {
        throw new PollOnly('HTTP 404 PUSH_GATEWAY_UNAVAILABLE');
      }
      if (this.#pollOnlyOn404) {
        throw new PollOnly('HTTP 404');
      }
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Failed(`Tilori ${res.status} on stream-ticket`, retryAfter(res));
    }
    const body: any = await res.json().catch(() => null);
    const url = eventsUrl(body?.events_url, this.#o.endpoint);
    if (typeof body?.ticket !== 'string' || !TICKET.test(body.ticket) || !url)
      throw new Failed('Tilori gave no usable push ticket');
    return { ticket: body.ticket, url };
  }

  /** Reads SSE until the stream ends; returns the last `retry:` hint. */
  async #read(res: Response, signal: AbortSignal): Promise<number | undefined> {
    if (!res.body) return undefined;
    if (signal.aborted) {
      await res.body.cancel().catch(() => {});
      return undefined;
    }
    const reader = res.body.getReader();
    const stop = () => void reader.cancel().catch(() => {});
    signal.addEventListener('abort', stop, { once: true });
    const decoder = new TextDecoder();
    let buffer = '';
    let event = '';
    let data = '';
    let frameId: string | undefined;
    let retryMs: number | undefined;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return retryMs;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > MAX_EVENT_BYTES) throw new Error('event too large');
        let nl: number;
        while ((nl = buffer.search(/\r\n|\r|\n/)) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + (buffer.startsWith('\r\n', nl) ? 2 : 1));
          if (line === '') {
            if (event === 'wake' && data) this.#frame(data, frameId);
            event = '';
            data = '';
            frameId = undefined;
            continue;
          }
          if (line.startsWith(':')) {
            this.hooks.alive();
            this.#steady();
            continue;
          }
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'event') event = value;
          else if (field === 'id') frameId = parseFrameId(value);
          else if (field === 'data') {
            data = data ? `${data}\n${value}` : value;
            if (data.length > MAX_EVENT_BYTES) throw new Error('event too large');
          } else if (field === 'retry' && /^\d{1,7}$/.test(value)) retryMs = Number(value);
        }
      }
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  /** Once per stream, when it has lived MIN_LIVED_MS (checked on each
   * heartbeat, frame and at its end): the outage is over. */
  #steady() {
    if (this.#steadied || this.#o.now() - this.#openedAt < MIN_LIVED_MS) return;
    this.#steadied = true;
    this.#failures = 0;
    this.#lostAt = 0;
    this.#saidDown = false;
    this.hooks.stable();
  }

  /** Parses an `event: wake` frame; validates all numeric fields are finite
   * non-negative integers and ignores anything else. */
  #frame(data: string, frameId: string | undefined) {
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return;
    }
    const signal = parseWakeSignal(raw);
    if (!signal) return;
    const validId = parseFrameId(frameId);
    if (validId) this.#lastEventId = validId;
    this.hooks.alive();
    this.#steady();
    this.hooks.frame(signal, validId);
  }
}
