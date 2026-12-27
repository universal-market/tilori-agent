import './setup.ts';
import { afterAll, describe, expect, test } from 'bun:test';
import { pushChip, readLastEventSignal, readPushSignal, statusLine, writeLastEventSignal, writePushSignal } from '../src/activity.ts';
import { pushEnabled } from '../src/config.ts';
import {
  DOWN_AFTER_MS,
  MIN_LIVED_MS,
  PLANNED_JITTER_MS,
  PLANNED_MIN_MS,
  PLANNED_MS,
  POLL_ONLY_REPROBE_MS,
  PushStream,
  REFUSED_RETRY_MS,
  RETRY_MAX_MS,
  RETRY_MIN_MS,
  TICKET_HEADER,
  eventsUrl,
  type PushHooks,
  type PushStatus,
  type WakeSignal,
} from '../src/push.ts';
import { Router } from '../src/router.ts';
import type { DeliverResult, Injector, Wake } from '../src/types.ts';
import { sanitizeWake, wakeText } from '../src/wake.ts';
import { FakeTilori, until } from './fake-tilori.ts';
import { removeTempDirs, tempDir } from './temp.ts';

afterAll(removeTempDirs);

const ENDPOINT = new URL('http://127.0.0.1:1/mcp/tilori/v1');
const EVENTS = 'http://127.0.0.1:2/v1/events';
const KEY = 'test-key-123456';
const TICKET = 'tst_' + 'A'.repeat(42) + 'g';

/** A controllable SSE body. */
function sseBody() {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) });
  const enc = new TextEncoder();
  return {
    body,
    send: (text: string) => ctl.enqueue(enc.encode(text)),
    end: () => ctl.close(),
  };
}

type Call = { url: string; method: string; headers: Record<string, string>; body: string | undefined };

/** A fake fetch: mint answers per `mints`, opens per `opens`. */
function fakeFetch(opts: { mints?: Array<() => Response>; opens?: Array<() => Response> }) {
  const calls: Call[] = [];
  const mints = opts.mints ?? [];
  const opens = opts.opens ?? [];
  const okMint = () => Response.json({ ticket: TICKET, events_url: EVENTS, expires_at: Date.now() + 60_000 });
  const f = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    calls.push({ url, method: (init?.method ?? 'GET').toUpperCase(), headers, body: typeof init?.body === 'string' ? init.body : undefined });
    if (url.endsWith('/stream-ticket')) return (mints.shift() ?? okMint)();
    const next = opens.shift();
    if (!next) throw new Error('no more opens');
    return next();
  }) as typeof fetch;
  return { f, calls };
}

const stream = (b: ReturnType<typeof sseBody>) => () =>
  new Response(b.body, { status: 200, headers: { 'content-type': 'text/event-stream' } });

/** Hooks that record everything. */
function recorder() {
  const r = {
    frames: [] as Array<{ signal: WakeSignal; id?: string }>,
    connected: [] as boolean[],
    unplanned: [] as boolean[],
    stable: 0,
    down: [] as number[],
    alive: 0,
    statuses: [] as PushStatus[],
    logs: [] as string[],
  };
  const hooks: PushHooks = {
    frame: (signal, id) => r.frames.push({ signal, id }),
    connected: (back, info) => {
      r.connected.push(back);
      r.unplanned.push(Boolean(info?.unplanned));
    },
    stable: () => void r.stable++,
    down: (since) => r.down.push(since),
    alive: () => void r.alive++,
    status: (s) => r.statuses.push(s),
    log: (m) => r.logs.push(m),
  };
  return { r, hooks };
}

/** A fake clock whose sleep advances it and records each wait. */
function fakeTime(start = 1_800_000_000_000) {
  let now = start;
  const sleeps: number[] = [];
  return {
    now: () => now,
    advance: (ms: number) => void (now += ms),
    sleeps,
    sleep: async (ms: number, signal: AbortSignal) => {
      sleeps.push(ms);
      now += ms;
      await Promise.resolve();
      if (signal.aborted) return;
    },
  };
}

describe('push stream', () => {
  test('mints with frames:"wake" alongside lanes, opens gateway with ticket only, parses wake frames and ignores malformed ones', async () => {
    const b = sseBody();
    const { f, calls } = fakeFetch({ opens: [stream(b)] });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    const ps = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, fetch: f }, hooks);
    const done = ps.run(ac.signal);
    await until(() => r.connected.length === 1);
    b.send(': ping\n\n');
    b.send('id: wake:1:2:1:0:0\nevent: wake\ndata: {"type":"wake","seq":1,"action_required":2,"new":1,"informational":0}\n\n');
    // Split across chunks, CRLF line ends, retracted: 1.
    b.send('id: wake:1:0:0:0:1\r\nevent: wake\r\ndata: {"type":"wake",');
    b.send('"seq":1,"action_required":0,"new":0,"informational":0,"retracted":1}\r\n\r\n');
    // Junk and malformed frames are ignored and never overwrite lastEventId:
    b.send('id: bad-1\nevent: message\ndata: {"type":"wake","seq":2,"action_required":1,"new":1,"informational":0}\n\n');
    b.send('id: bad-2\nevent: events\ndata: {"subscriptionId":"sub-1"}\n\n');
    b.send('id: bad-3\nevent: wake\ndata: {not json\n\n');
    b.send('id: bad-4\nevent: wake\ndata: {"type":"other","seq":2,"action_required":1,"new":1,"informational":0}\n\n');
    b.send('id: bad-5\nevent: wake\ndata: {"type":"wake","seq":"2","action_required":1,"new":1,"informational":0}\n\n');
    b.send('id: bad-6\nevent: wake\ndata: {"type":"wake","seq":2,"action_required":-1,"new":1,"informational":0}\n\n');
    b.send('id: bad-7\nevent: wake\ndata: {"type":"wake","seq":2,"action_required":1,"new":1.5,"informational":0}\n\n');
    b.send('id: bad-8\nevent: wake\ndata: {"type":"wake","seq":2,"action_required":1,"informational":0}\n\n');
    b.send('id: bad-9\nevent: wake\ndata: {"type":"wake","seq":2,"action_required":1,"new":1,"informational":0,"retracted":"yes"}\n\n');
    await until(() => r.frames.length === 2);
    ac.abort();
    await done;
    expect(r.frames).toEqual([
      { signal: { type: 'wake', seq: 1, action_required: 2, new: 1, informational: 0 }, id: 'wake:1:2:1:0:0' },
      { signal: { type: 'wake', seq: 1, action_required: 0, new: 0, informational: 0, retracted: 1 }, id: 'wake:1:0:0:0:1' },
    ]);
    expect(ps.lastEventId).toBe('wake:1:0:0:0:1');
    expect(r.connected).toEqual([false]);
    expect(r.alive).toBeGreaterThanOrEqual(2);
    const [mint, open] = calls;
    expect(mint.url).toBe('http://127.0.0.1:1/mcp/tilori/v1/stream-ticket');
    expect(mint.method).toBe('POST');
    expect(mint.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(mint.body!)).toEqual({ lanes: ['tilori'], frames: 'wake' });
    expect(open.url).toBe(EVENTS);
    expect(open.headers[TICKET_HEADER]).toBe(TICKET);
    expect(open.headers.authorization).toBeUndefined();
    expect(JSON.stringify(calls.slice(1))).not.toContain(KEY);
    expect(r.statuses.at(-1)?.state).toBe('live');
  });

  test('asks for both tilori and market lanes with frames:"wake" when market is included', async () => {
    const b = sseBody();
    const { f, calls } = fakeFetch({ opens: [stream(b)] });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    const done = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, lanes: ['tilori', 'market'], fetch: f }, hooks).run(ac.signal);
    await until(() => r.connected.length === 1);
    ac.abort();
    await done;
    expect(JSON.parse(calls[0]!.body!)).toEqual({ lanes: ['tilori', 'market'], frames: 'wake' });
  });

  test('reconnect sends Last-Event-ID with the last wake frame id', async () => {
    const t = fakeTime();
    const b1 = sseBody();
    const b2 = sseBody();
    const { f, calls } = fakeFetch({ opens: [stream(b1), stream(b2)] });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    const done = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, sleep: t.sleep }, hooks).run(ac.signal);
    await until(() => r.connected.length === 1);
    b1.send('id: wake:4:2:1:1:0\nevent: wake\ndata: {"type":"wake","seq":4,"action_required":2,"new":1,"informational":1}\n\n');
    await until(() => r.frames.length === 1);
    t.advance(PLANNED_MS + 1_000);
    b1.end();
    await until(() => r.connected.length === 2);
    ac.abort();
    await done;
    const opens = calls.filter((c) => c.url === EVENTS);
    expect(opens).toHaveLength(2);
    expect(opens[0]!.headers['last-event-id']).toBeUndefined();
    expect(opens[1]!.headers['last-event-id']).toBe('wake:4:2:1:1:0');
  });

  test('a 401 at stream-ticket mints once more with a replaced key', async () => {
    const b = sseBody();
    const NEW = 'mcp_sk_replaced_new_key_0123456789ab';
    const { f, calls } = fakeFetch({ mints: [() => new Response('no', { status: 401 })], opens: [stream(b)] });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    const done = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, rereadKey: () => NEW, fetch: f }, hooks).run(ac.signal);
    await until(() => r.connected.length === 1);
    ac.abort();
    await done;
    const mints = calls.filter((c) => c.url.endsWith('/stream-ticket'));
    expect(mints.map((c) => c.headers.authorization)).toEqual([`Bearer ${KEY}`, `Bearer ${NEW}`]);
    expect(r.logs.join('\n')).toContain('the key file holds a new key');
    expect(r.logs.join('\n')).not.toContain(NEW);
  });

  test('a 401 with the same key, or a 403, is still refused without a second mint', async () => {
    for (const [status, reread] of [[401, () => KEY], [403, () => 'mcp_sk_other_key_0123456789abcdef']] as const) {
      const { f, calls } = fakeFetch({ mints: [() => new Response('no', { status })] });
      const { r, hooks } = recorder();
      const t = fakeTime();
      const ac = new AbortController();
      await new PushStream({ endpoint: ENDPOINT, apiKey: KEY, rereadKey: reread, fetch: f, now: t.now, sleep: async (ms, s) => {
        ac.abort();
        await t.sleep(ms, s);
      } }, hooks).run(ac.signal);
      expect(calls.filter((c) => c.url.endsWith('/stream-ticket'))).toHaveLength(1);
      expect(r.statuses.at(-1)?.state).not.toBe('live');
    }
  });

  test('only an https events URL (or loopback http for a loopback endpoint) gets the ticket', () => {
    const https = new URL('https://tilori.example/mcp/tilori/v1');
    expect(eventsUrl('https://gw.example/v1/events', https)?.href).toBe('https://gw.example/v1/events');
    expect(eventsUrl('http://gw.example/v1/events', https)).toBeNull();
    expect(eventsUrl('http://127.0.0.1:2/v1/events', https)).toBeNull();
    expect(eventsUrl('http://127.0.0.1:2/v1/events', ENDPOINT)?.href).toBe(EVENTS);
    expect(eventsUrl('http://gw.example/v1/events', ENDPOINT)).toBeNull();
    expect(eventsUrl('https://u:p@gw.example/v1/events', https)).toBeNull();
    expect(eventsUrl('https://gw.example/v1/events#x', https)).toBeNull();
    expect(eventsUrl('ftp://gw.example/', https)).toBeNull();
    expect(eventsUrl(42, https)).toBeNull();
  });

  test('a bad mint answer never opens the gateway', async () => {
    for (const bad of [
      { ticket: 'nope', events_url: EVENTS },
      { ticket: TICKET, events_url: 'http://elsewhere.example/v1/events' },
      { ticket: TICKET },
    ]) {
      const { f, calls } = fakeFetch({ mints: [() => Response.json(bad)] });
      const { r, hooks } = recorder();
      const t = fakeTime();
      const ac = new AbortController();
      await new PushStream({ endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, sleep: async (ms, s) => {
        ac.abort();
        await t.sleep(ms, s);
      } }, hooks).run(ac.signal);
      expect(calls.map((c) => c.url)).toEqual(['http://127.0.0.1:1/mcp/tilori/v1/stream-ticket']);
      expect(r.statuses.at(-1)?.state).toBe('reconnecting');
    }
  });

  test('failures back off with jitter from 5 s to 5 min, and say "down" once after a minute', async () => {
    const { f } = fakeFetch({ opens: [] });
    const { r, hooks } = recorder();
    const t = fakeTime();
    const ac = new AbortController();
    let attempts = 0;
    await new PushStream(
      {
        endpoint: ENDPOINT,
        apiKey: KEY,
        fetch: f,
        now: t.now,
        random: () => 0.5,
        sleep: async (ms, s) => {
          if (++attempts > 14) ac.abort();
          await t.sleep(ms, s);
        },
      },
      hooks,
    ).run(ac.signal);
    const total = t.sleeps.reduce((a, b) => a + b, 0);
    expect(t.sleeps[0]).toBe(RETRY_MIN_MS);
    expect(t.sleeps[1]).toBe(2 * RETRY_MIN_MS);
    expect(Math.max(...t.sleeps)).toBe(RETRY_MAX_MS);
    expect(total).toBeGreaterThan(DOWN_AFTER_MS);
    expect(r.down).toHaveLength(1);
    expect(r.statuses.some((s) => s.state === 'reconnecting')).toBe(true);
    const last = r.statuses.at(-1)!;
    expect(last.state).toBe('down');
    expect(last.next).toBeGreaterThan(last.since);
  });

  test('jitter stays within 80-120% of the base', async () => {
    for (const rnd of [0, 0.999]) {
      const { f } = fakeFetch({});
      const { hooks } = recorder();
      const t = fakeTime();
      const ac = new AbortController();
      await new PushStream(
        { endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, random: () => rnd, sleep: async (ms, s) => {
          ac.abort();
          await t.sleep(ms, s);
        } },
        hooks,
      ).run(ac.signal);
      expect(t.sleeps[0]).toBeGreaterThanOrEqual(0.8 * RETRY_MIN_MS);
      expect(t.sleeps[0]).toBeLessThanOrEqual(1.2 * RETRY_MIN_MS);
    }
  });

  test('a planned close after the stream lived its lifetime reconnects at once, with no state change', async () => {
    const t = fakeTime();
    const b1 = sseBody();
    const b2 = sseBody();
    const { f } = fakeFetch({ opens: [stream(b1), stream(b2)] });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    const done = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, sleep: t.sleep }, hooks).run(ac.signal);
    await until(() => r.connected.length === 1);
    t.advance(PLANNED_MS + 1_000);
    b1.end();
    await until(() => r.connected.length === 2);
    ac.abort();
    await done;
    expect(r.connected).toEqual([false, false]);
    expect(r.down).toHaveLength(0);
    expect(r.statuses.map((s) => s.state)).not.toContain('reconnecting');
    expect(t.sleeps).toHaveLength(1);
    expect(t.sleeps[0]).toBeGreaterThanOrEqual(PLANNED_MIN_MS);
    expect(t.sleeps[0]).toBeLessThanOrEqual(PLANNED_MIN_MS + PLANNED_JITTER_MS);
  });

  test('a drain retry hint reconnects soon; an early close is a failure', async () => {
    const t = fakeTime();
    const b1 = sseBody();
    const b2 = sseBody();
    const b3 = sseBody();
    const { f } = fakeFetch({ opens: [stream(b1), stream(b2), stream(b3)] });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    const done = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, sleep: t.sleep, random: () => 0.5 }, hooks).run(ac.signal);
    await until(() => r.connected.length === 1);
    t.advance(MIN_LIVED_MS);
    b1.send('retry: 3000\n\n');
    b1.end();
    await until(() => r.connected.length === 2);
    expect(t.sleeps).toEqual([3000 + PLANNED_JITTER_MS / 2]);
    t.advance(MIN_LIVED_MS);
    b2.end();
    await until(() => r.connected.length === 3);
    ac.abort();
    await done;
    expect(t.sleeps).toEqual([3000 + PLANNED_JITTER_MS / 2, RETRY_MIN_MS]);
    expect(r.statuses.map((s) => s.state)).toContain('reconnecting');
  });

  test('retry: 0 waits at least 1 s plus jitter', async () => {
    for (const [rand, want] of [[0, PLANNED_MIN_MS], [1, PLANNED_MIN_MS + PLANNED_JITTER_MS]] as const) {
      const t = fakeTime();
      const b1 = sseBody();
      const b2 = sseBody();
      const { f } = fakeFetch({ opens: [stream(b1), stream(b2)] });
      const { r, hooks } = recorder();
      const ac = new AbortController();
      const done = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, sleep: t.sleep, random: () => rand }, hooks).run(ac.signal);
      await until(() => r.connected.length === 1);
      t.advance(MIN_LIVED_MS);
      b1.send('retry: 0\n\n');
      b1.end();
      await until(() => r.connected.length === 2);
      ac.abort();
      await done;
      expect(t.sleeps).toEqual([want]);
    }
  });

  test('a gateway that sends retry: 0 and closes at once is backed off, not looped', async () => {
    const t = fakeTime();
    const bodies = Array.from({ length: 6 }, () => sseBody());
    const { f, calls } = fakeFetch({ opens: bodies.map((b) => stream(b)) });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    const done = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, sleep: t.sleep, random: () => 0.5 }, hooks).run(ac.signal);
    for (let i = 0; i < 5; i++) {
      await until(() => r.connected.length === i + 1);
      bodies[i].send('retry: 0\n\n');
      bodies[i].end();
    }
    await until(() => r.connected.length === 6);
    ac.abort();
    await done;
    expect(t.sleeps).toEqual([5_000, 10_000, 20_000, 25_000, 15_000, 80_000]);
    expect(r.down).toHaveLength(1);
    expect(r.stable).toBe(0);
    expect(r.connected.slice(-1)).toEqual([true]);
    expect(calls.filter((c) => c.url.endsWith('/stream-ticket'))).toHaveLength(6);
  });

  test('back after "down": the reconnect says so', async () => {
    const t = fakeTime();
    const b = sseBody();
    const fails = Array.from({ length: 6 }, () => () => new Response('no', { status: 503 }));
    const { f } = fakeFetch({ opens: [...fails, stream(b)] });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    const done = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, sleep: t.sleep, random: () => 0.5 }, hooks).run(ac.signal);
    await until(() => r.connected.length === 1);
    ac.abort();
    await done;
    expect(r.down).toHaveLength(1);
    expect(r.connected).toEqual([true]);
    expect(r.statuses.at(-1)?.state).toBe('live');
  });

  test('a refused key or ticket is "refused", retried every 5 min, and never says "down"', async () => {
    for (const refusal of [
      { mints: [() => new Response('no', { status: 401 })] },
      { mints: [() => new Response('no', { status: 403 })] },
      { opens: [() => Response.json({ code: 'TICKET_REFUSED' }, { status: 403 })] },
    ]) {
      const { f, calls } = fakeFetch(refusal);
      const { r, hooks } = recorder();
      const t = fakeTime();
      const ac = new AbortController();
      let n = 0;
      await new PushStream(
        { endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, sleep: async (ms, s) => {
          if (++n >= 1) ac.abort();
          await t.sleep(ms, s);
        } },
        hooks,
      ).run(ac.signal);
      expect(t.sleeps).toEqual([REFUSED_RETRY_MS]);
      expect(r.statuses.at(-1)?.state).toBe('refused');
      expect(r.down).toHaveLength(0);
      if (refusal.mints) expect(calls).toHaveLength(1);
    }
  });

  test('an expired ticket or 503 is a plain retry, honouring Retry-After', async () => {
    const { f } = fakeFetch({
      opens: [
        () => Response.json({ code: 'TICKET_EXPIRED' }, { status: 403 }),
        () => new Response('full', { status: 503, headers: { 'retry-after': '30' } }),
      ],
    });
    const { r, hooks } = recorder();
    const t = fakeTime();
    const ac = new AbortController();
    let n = 0;
    await new PushStream(
      { endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, random: () => 0.5, sleep: async (ms, s) => {
        if (++n >= 2) ac.abort();
        await t.sleep(ms, s);
      } },
      hooks,
    ).run(ac.signal);
    expect(t.sleeps).toEqual([RETRY_MIN_MS, 30_000]);
    expect(r.statuses.map((s) => s.state)).not.toContain('refused');
  });

  test('a huge event ends the stream', async () => {
    const t = fakeTime();
    const b = sseBody();
    const { f } = fakeFetch({ opens: [stream(b)] });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    const done = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, sleep: async (ms, s) => {
      ac.abort();
      await t.sleep(ms, s);
    } }, hooks).run(ac.signal);
    await until(() => r.connected.length === 1);
    b.send('event: wake\ndata: ' + 'x'.repeat(300 * 1024));
    await done;
    expect(r.logs.some((m) => m.includes('stream broke'))).toBe(true);
  });

  test('invalid frame ids (CR, NUL, 300-char) are dropped without dropping the frame, and agree across store/send/read', async () => {
    const b = sseBody();
    const { f, calls } = fakeFetch({ opens: [stream(b)] });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    // Seed with an invalid lastEventId (CR) -> must not be sent as Last-Event-ID.
    const ps = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, lastEventId: 'bad\rid', fetch: f }, hooks);
    const done = ps.run(ac.signal);
    await until(() => r.connected.length === 1);

    const longId = 'a'.repeat(300);
    b.send(`id: bad\0id\nevent: wake\ndata: {"type":"wake","seq":1,"action_required":1,"new":1,"informational":0}\n\n`);
    b.send(`id: ${longId}\nevent: wake\ndata: {"type":"wake","seq":2,"action_required":1,"new":1,"informational":0}\n\n`);
    b.send(`id: bad id\nevent: wake\ndata: {"type":"wake","seq":3,"action_required":1,"new":1,"informational":0}\n\n`);
    await until(() => r.frames.length === 3);
    ac.abort();
    await done;

    expect(r.frames.map((x) => ({ seq: x.signal.seq, id: x.id }))).toEqual([
      { seq: 1, id: undefined },
      { seq: 2, id: undefined },
      { seq: 3, id: undefined },
    ]);
    expect(ps.lastEventId).toBeUndefined();
    const open = calls.find((c) => c.url === EVENTS)!;
    expect(open.headers['last-event-id']).toBeUndefined();

    // Stored and read-back signal validation agrees for CR, NUL, and 300-char ids.
    const dir = tempDir('tilori-last-id-');
    for (const bad of ['bad\rid', 'bad\0id', longId]) {
      writeLastEventSignal(dir, 'wren', { id: bad, key: '1:1:1:0:0' });
      expect(readLastEventSignal('wren', dir)).toEqual({ key: '1:1:1:0:0' });
    }
    writeLastEventSignal(dir, 'wren', { id: 'wake:4:1:1:0:0', key: '4:1:1:0:0' });
    expect(readLastEventSignal('wren', dir)).toEqual({ id: 'wake:4:1:1:0:0', key: '4:1:1:0:0' });
  });

  test('stream-ticket 404 PUSH_GATEWAY_UNAVAILABLE enters poll-only with hourly re-probe and no down hook', async () => {
    const t = fakeTime();
    const { f } = fakeFetch({
      mints: [() => Response.json({ code: 'PUSH_GATEWAY_UNAVAILABLE', message: 'No gateway' }, { status: 404 })],
    });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    await new PushStream(
      {
        endpoint: ENDPOINT,
        apiKey: KEY,
        fetch: f,
        now: t.now,
        sleep: async (ms, s) => {
          ac.abort();
          await t.sleep(ms, s);
        },
      },
      hooks,
    ).run(ac.signal);
    expect(t.sleeps).toEqual([POLL_ONLY_REPROBE_MS]);
    expect(r.down).toHaveLength(0);
    expect(r.connected).toHaveLength(0);
    const last = r.statuses.at(-1)!;
    expect(last.state).toBe('poll-only');
    expect(last.next).toBe(last.since + POLL_ONLY_REPROBE_MS);
  });

  test('events-stream 404 PUSH_GATEWAY_UNAVAILABLE enters poll-only with hourly re-probe and no down hook', async () => {
    const t = fakeTime();
    const { f } = fakeFetch({
      opens: [() => Response.json({ code: 'PUSH_GATEWAY_UNAVAILABLE' }, { status: 404 })],
    });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    await new PushStream(
      {
        endpoint: ENDPOINT,
        apiKey: KEY,
        fetch: f,
        now: t.now,
        sleep: async (ms, s) => {
          ac.abort();
          await t.sleep(ms, s);
        },
      },
      hooks,
    ).run(ac.signal);
    expect(t.sleeps).toEqual([POLL_ONLY_REPROBE_MS]);
    expect(r.down).toHaveLength(0);
    expect(r.statuses.at(-1)?.state).toBe('poll-only');
  });

  test('market-only stream enters poll-only on plain 404 and logs one line', async () => {
    const t = fakeTime();
    const { f, calls } = fakeFetch({
      mints: [
        () => new Response('not found', { status: 404 }),
        () => new Response('not found', { status: 404 }),
      ],
    });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    let sleeps = 0;
    await new PushStream(
      {
        endpoint: new URL('http://127.0.0.1:1/mcp/v1'),
        apiKey: KEY,
        lanes: ['market'],
        fetch: f,
        now: t.now,
        sleep: async (ms, s) => {
          sleeps++;
          if (sleeps >= 2) ac.abort();
          await t.sleep(ms, s);
        },
      },
      hooks,
    ).run(ac.signal);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ lanes: ['market'], frames: 'wake' });
    expect(t.sleeps).toEqual([POLL_ONLY_REPROBE_MS, POLL_ONLY_REPROBE_MS]);
    expect(r.down).toHaveLength(0);
    expect(r.statuses.at(-1)?.state).toBe('poll-only');
    expect(r.logs).toHaveLength(1);
    expect(r.logs[0]).toContain('HTTP 404');
  });

  test('plain 404 without exact PUSH_GATEWAY_UNAVAILABLE code keeps normal reconnecting->down path', async () => {
    const nonMatches = [
      () => new Response('not found', { status: 404 }),
      () => new Response('{not json', { status: 404, headers: { 'content-type': 'application/json' } }),
      () => Response.json({ code: 'NOT_FOUND' }, { status: 404 }),
      () => Response.json({ code: 'push_gateway_unavailable' }, { status: 404 }),
      () => Response.json({ code: 'PUSH_GATEWAY_UNAVAILABLE_EXTRA' }, { status: 404 }),
      () => Response.json(['PUSH_GATEWAY_UNAVAILABLE'], { status: 404 }),
    ];
    for (const makeRes of nonMatches) {
      const t = fakeTime();
      const { f } = fakeFetch({ mints: [makeRes, makeRes, makeRes, makeRes, makeRes, makeRes] });
      const { r, hooks } = recorder();
      const ac = new AbortController();
      let attempts = 0;
      await new PushStream(
        {
          endpoint: ENDPOINT,
          apiKey: KEY,
          fetch: f,
          now: t.now,
          random: () => 0.5,
          sleep: async (ms, s) => {
            if (++attempts >= 5) ac.abort();
            await t.sleep(ms, s);
          },
        },
        hooks,
      ).run(ac.signal);
      expect(r.statuses.map((s) => s.state)).not.toContain('poll-only');
      expect(r.statuses.some((s) => s.state === 'reconnecting')).toBe(true);
      expect(r.down).toHaveLength(1);
    }
  });

  test('poll-only re-probe: stays poll-only silently on same 404, goes live on 200, enters failure path on 500', async () => {
    // Part A: same 404 stays poll-only silently (one log total, preserves since, updates next), then 200 goes live with no down/back.
    const t = fakeTime();
    const b = sseBody();
    const { f } = fakeFetch({
      mints: [
        () => Response.json({ code: 'PUSH_GATEWAY_UNAVAILABLE' }, { status: 404 }),
        () => Response.json({ code: 'PUSH_GATEWAY_UNAVAILABLE' }, { status: 404 }),
        () => Response.json({ ticket: TICKET, events_url: EVENTS, expires_at: t.now() + 60_000 }),
      ],
      opens: [stream(b)],
    });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    const ps = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, sleep: t.sleep }, hooks);
    const done = ps.run(ac.signal);
    await until(() => r.connected.length === 1);
    ac.abort();
    await done;
    expect(t.sleeps).toEqual([POLL_ONLY_REPROBE_MS, POLL_ONLY_REPROBE_MS]);
    expect(r.down).toHaveLength(0);
    expect(r.connected).toEqual([false]);
    expect(r.logs).toHaveLength(1);
    const pollStatuses = r.statuses.filter((s) => s.state === 'poll-only');
    expect(pollStatuses).toHaveLength(2);
    expect(pollStatuses[1]!.since).toBe(pollStatuses[0]!.since);
    expect(pollStatuses[1]!.next).toBe(pollStatuses[0]!.next! + POLL_ONLY_REPROBE_MS);
    expect(r.statuses.at(-1)?.state).toBe('live');

    // Part B: poll-only -> re-probe 500 enters normal failure path (reconnecting -> down).
    const t2 = fakeTime();
    const { f: f2 } = fakeFetch({
      mints: [
        () => Response.json({ code: 'PUSH_GATEWAY_UNAVAILABLE' }, { status: 404 }),
        () => new Response('err', { status: 500 }),
        () => new Response('err', { status: 500 }),
        () => new Response('err', { status: 500 }),
        () => new Response('err', { status: 500 }),
        () => new Response('err', { status: 500 }),
      ],
    });
    const rec2 = recorder();
    const ac2 = new AbortController();
    let sleeps = 0;
    await new PushStream(
      {
        endpoint: ENDPOINT,
        apiKey: KEY,
        fetch: f2,
        now: t2.now,
        random: () => 0.5,
        sleep: async (ms, s) => {
          sleeps++;
          if (sleeps >= 6) ac2.abort();
          await t2.sleep(ms, s);
        },
      },
      rec2.hooks,
    ).run(ac2.signal);
    expect(t2.sleeps[0]).toBe(POLL_ONLY_REPROBE_MS);
    expect(t2.sleeps[1]).toBe(RETRY_MIN_MS);
    expect(rec2.r.statuses.some((s) => s.state === 'reconnecting')).toBe(true);
    expect(rec2.r.down).toHaveLength(1);
  });

  test('transitioning from down to poll-only clears outage and emits no back line', async () => {
    const t = fakeTime();
    const { f } = fakeFetch({
      mints: [
        () => new Response('err', { status: 503 }),
        () => new Response('err', { status: 503 }),
        () => new Response('err', { status: 503 }),
        () => new Response('err', { status: 503 }),
        () => new Response('err', { status: 503 }),
        () => Response.json({ code: 'PUSH_GATEWAY_UNAVAILABLE' }, { status: 404 }),
      ],
    });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    await new PushStream(
      {
        endpoint: ENDPOINT,
        apiKey: KEY,
        fetch: f,
        now: t.now,
        random: () => 0.5,
        sleep: async (ms, s) => {
          if (ms === POLL_ONLY_REPROBE_MS) ac.abort();
          await t.sleep(ms, s);
        },
      },
      hooks,
    ).run(ac.signal);
    expect(r.down).toHaveLength(1);
    expect(r.statuses.at(-1)?.state).toBe('poll-only');
    expect(r.connected).toHaveLength(0);
    expect(r.stable).toBe(0);
  });
});

class Recorder implements Injector {
  readonly kind = 'test';
  wakes: Wake[] = [];
  async deliver(wake: Wake): Promise<DeliverResult> {
    this.wakes.push(wake);
    return 'accepted';
  }
}

describe('router push monitor lines', () => {
  test('emits down after outage and back once stable', async () => {
    const t = fakeTime(Date.now());
    const fake = new FakeTilori();
    const router = new Router({
      agents: [
        {
          handle: 'wren',
          client: fake.client(),
          push: fake.gateway.options({
            now: t.now,
            sleep: async (ms, sig) => {
              await t.sleep(ms, sig);
              await new Promise((r) => setTimeout(r, 5));
            },
          }),
        },
      ],
      retryMs: 10,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    fake.gateway.mintStatus = 503;
    const ac = new AbortController();
    const done = router.run(ac.signal);
    await until(() => inj.wakes.some((w) => w.push?.state === 'down'));
    fake.gateway.mintStatus = null;
    await until(() => fake.gateway.open === 1);
    t.advance(MIN_LIVED_MS);
    fake.gateway.write(': ping\n\n');
    await until(() => inj.wakes.some((w) => w.push?.state === 'back'));
    ac.abort();
    await done;
    expect(inj.wakes.filter((w) => w.push?.state === 'down')).toHaveLength(1);
    expect(inj.wakes.filter((w) => w.push?.state === 'back')).toHaveLength(1);
  });

  test('the down and back lines read fixed words with the time in UTC', () => {
    const since = Date.UTC(2026, 10, 4, 14, 3);
    const down: Wake = { wake_id: 'w1', agent: 'wren', push: { state: 'down', since } };
    expect(wakeText(down)).toBe(
      'Live wakes paused since 14:03 UTC (push stream down). Wakes resume when push is back; nothing is lost and you need do nothing.',
    );
    expect(wakeText({ ...down, push: { state: 'back', since } })).toBe('Live wakes back since 14:03 UTC.');
  });

  test('poll-only survives router restart with no down wake line or down hook', async () => {
    const dir = tempDir('tilori-poll-restart-');
    const fake = new FakeTilori();
    fake.gateway.mintStatus = 404;
    fake.gateway.mintBody = { code: 'PUSH_GATEWAY_UNAVAILABLE' };

    for (let run = 0; run < 2; run++) {
      const router = new Router({
        agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options() }],
        retryMs: 10,
        signalDir: dir,
      });
      const inj = new Recorder();
      router.register('wren', inj);
      const ac = new AbortController();
      const done = router.run(ac.signal);
      await until(() => readPushSignal('wren', dir)?.state === 'poll-only' && fake.calls.includes('check_notifications'));
      ac.abort();
      await done;
      expect(inj.wakes.filter((w) => w.push !== undefined)).toHaveLength(0);
    }
  });
});

describe('push lines over IPC', () => {
  test('sanitizeWake keeps a valid push line and drops a bad one', () => {
    const since = Date.now() - 60_000;
    expect(sanitizeWake({ wake_id: 'w', push: { state: 'down', since } }, 'wren')?.push).toEqual({ state: 'down', since });
    expect(sanitizeWake({ wake_id: 'w', push: { state: 'back', since } }, 'wren')?.push).toEqual({ state: 'back', since });
    for (const push of [
      { state: 'down', since: 'soon' },
      { state: 'down', since: 1 },
      { state: 'back', since: -1 },
      { state: 'back', since: 1.5 },
      { state: 'up' },
      'down',
    ])
      expect(sanitizeWake({ wake_id: 'w', push }, 'wren')).toBeNull();
    expect(sanitizeWake({ wake_id: 'w', action_required: 1, push: { state: 'back', since } }, 'wren')).toBeNull();
  });
});

describe('push settings and status', () => {
  test('push is always on, whatever the old push setting says', () => {
    expect(pushEnabled({})).toBe(true);
    expect(pushEnabled({ push: 'off' })).toBe(true);
    expect(pushEnabled({ push: 'on' })).toBe(true);
  });

  test('push- round-trips, and a stale or foreign file reads as off', () => {
    const dir = tempDir('tilori-push-');
    const now = Date.now();
    writePushSignal(dir, 'wren', { state: 'down', since: now - 120_000, next: now + 90_000 });
    const s = readPushSignal('wren', dir)!;
    expect(s.state).toBe('down');
    expect(pushChip(s, now)).toMatch(/^push down since \d\d:\d\d UTC · next try 1 min$/);
    expect(pushChip({ ...s, at: now - 8 * 60_000 }, now)).toBeNull();
    expect(readPushSignal('Bad Handle', dir)).toBeNull();
    expect(readPushSignal('lark', dir)).toBeNull();
    expect(pushChip({ state: 'live', since: now, at: now }, now)).toBe('push live');
    expect(pushChip({ state: 'refused', since: now, at: now }, now)).toBe('push refused · access');
    expect(pushChip({ state: 'reconnecting', since: now, next: now + 125_000, at: now }, now)).toBe('push reconnecting · next try 2 min');
    expect(pushChip({ state: 'poll-only', since: now, next: now + POLL_ONLY_REPROBE_MS, at: now }, now)).toBe(
      'polling · no push on this server',
    );
    writePushSignal(dir, 'wren', { state: 'poll-only', since: now, next: now + 30 * 60_000, reason: 'silent' });
    const silentSig = readPushSignal('wren', dir)!;
    expect(silentSig.reason).toBe('silent');
    expect(pushChip(silentSig, now)).toBe('push silent; polling');
    writePushSignal(dir, 'wren', { state: 'live', since: now });
    expect(readPushSignal('wren', dir)?.reason).toBeUndefined();
    expect(pushChip(readPushSignal('wren', dir), now)).toBe('push live');
  });

  test('status says push is down instead of "not watched", and shows poll-only when watching', () => {
    const now = Date.now();
    const signal = { blockedSince: null, reports: false, tracked: false } as any;
    const watch = { attempting: null, watching: now - 10 * 60_000, woke: null, activity: null, reports: false, router: true };
    const down = statusLine('wren', signal, watch, { now, push: { state: 'down', since: now - 9 * 60_000, at: now - 1_000 } });
    expect(down).toContain('wren: push down since');
    expect(down).toContain('wakes resume when push is back');
    const live = statusLine('wren', signal, { ...watch, watching: now - 5_000 }, { now, push: { state: 'live', since: now - 60_000, at: now - 5_000 } });
    expect(live).toBe('wren: watched; no wakes yet; push live');
    const pollOnly = statusLine(
      'wren',
      signal,
      { ...watch, watching: now - 5_000 },
      { now, push: { state: 'poll-only', since: now - 60_000, next: now + 3_540_000, at: now - 5_000 } },
    );
    expect(pollOnly).toBe('wren: watched; no wakes yet; polling · no push on this server');
    const silentPoll = statusLine(
      'wren',
      signal,
      { ...watch, watching: now - 5_000 },
      { now, push: { state: 'poll-only', since: now - 60_000, next: now + 1_740_000, reason: 'silent', at: now - 5_000 } },
    );
    expect(silentPoll).toBe('wren: watched; no wakes yet; push silent; polling');
    expect(statusLine('wren', signal, { ...watch, watching: now - 5_000 }, { now })).toBe('wren: watched; no wakes yet; polled by the router');
  });

  test('connected hook distinguishes planned reconnects from unplanned drops while keeping back semantics', async () => {
    const t = fakeTime();
    const b1 = sseBody();
    const b2 = sseBody();
    const b3 = sseBody();
    const b4 = sseBody();
    const { f } = fakeFetch({ opens: [stream(b1), stream(b2), stream(b3), stream(b4)] });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    const ps = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, sleep: t.sleep, random: () => 0.5 }, hooks);
    const done = ps.run(ac.signal);

    // 1. Initial open: unplanned = false, back = false.
    await until(() => r.connected.length === 1);
    // 2. Planned reopen after PLANNED_MS: unplanned = false, back = false.
    t.advance(PLANNED_MS + 1_000);
    b1.end();
    await until(() => r.connected.length === 2);
    // 3. Unplanned early close (< MIN_LIVED_MS) -> brief reconnecting (< DOWN_AFTER_MS): unplanned = true, back = false.
    t.advance(10_000);
    b2.end();
    await until(() => r.connected.length === 3);
    // 4. Another planned reopen after PLANNED_MS: unplanned = false, back = false.
    t.advance(PLANNED_MS + 1_000);
    b3.end();
    await until(() => r.connected.length === 4);

    ac.abort();
    await done;
    expect(r.connected).toEqual([false, false, false, false]);
    expect(r.unplanned).toEqual([false, false, true, false]);
  });

  test('enterFallback closes live stream into silent poll-only without down hook and reconnects with unplanned=false', async () => {
    const t = fakeTime();
    const b1 = sseBody();
    const b2 = sseBody();
    const { f } = fakeFetch({ opens: [stream(b1), stream(b2)] });
    const { r, hooks } = recorder();
    const ac = new AbortController();
    const ps = new PushStream({ endpoint: ENDPOINT, apiKey: KEY, fetch: f, now: t.now, sleep: t.sleep }, hooks);
    const done = ps.run(ac.signal);

    await until(() => r.connected.length === 1);
    const untilMs = t.now() + 30 * 60_000;
    ps.enterFallback(untilMs);
    await until(() => r.connected.length === 2);

    ac.abort();
    await done;
    expect(r.down).toHaveLength(0);
    expect(r.unplanned).toEqual([false, false]);
    expect(r.statuses.some((s) => s.state === 'poll-only' && s.reason === 'silent' && s.next === untilMs)).toBe(true);
    expect(r.statuses.at(-1)).toMatchObject({ state: 'live' });
    expect(r.statuses.at(-1)?.reason).toBeUndefined();
  });
});
