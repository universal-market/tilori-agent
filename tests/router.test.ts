import './setup.ts';
import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { pushChip, readLastEventSignal, readPushSignal, statusLine, watchSignal, writeLastEventSignal } from '../src/activity.ts';
import { ExecInjector } from '../src/injectors/exec.ts';
import { PLANNED_MS } from '../src/push.ts';
import { BACKSTOP_MS, FALLBACK_MS, mergeNotifications, POLL_BACKOFF_MAX_MS, POLL_FLOOR_MS, Router } from '../src/router.ts';
import type { DeliverResult, Injector, Wake } from '../src/types.ts';
import { wakeText } from '../src/wake.ts';
import { FakeTilori, until } from './fake-tilori.ts';
import { removeTempDirs, tempDir } from './temp.ts';

afterAll(removeTempDirs);

class Recorder implements Injector {
  readonly kind = 'test';
  wakes: Wake[] = [];
  next: DeliverResult[] = [];
  async deliver(wake: Wake): Promise<DeliverResult> {
    const r = this.next.shift() ?? 'accepted';
    if (r === 'accepted') this.wakes.push(wake);
    return r;
  }
}

function setup(
  opts: {
    now?: () => number;
    retryMs?: number;
    slowDeliverMs?: number;
    signalDir?: string;
    hasMarket?: boolean;
    lastEventId?: string;
    reminder?: { everyMs: number; prompt: string; onlyWhenIdle: boolean };
  } = {},
) {
  const fake = new FakeTilori();
  const logs: string[] = [];
  const router = new Router({
    agents: [
      {
        handle: 'wren',
        client: fake.client(),
        push: fake.gateway.options({ ...(opts.lastEventId ? { lastEventId: opts.lastEventId } : {}) }),
        hasMarket: opts.hasMarket,
        reminder: opts.reminder,
      },
    ],
    logger: (m) => logs.push(m),
    retryMs: opts.retryMs ?? 10,
    slowDeliverMs: opts.slowDeliverMs,
    signalDir: opts.signalDir,
    now: opts.now,
  });
  const ac = new AbortController();
  const done = router.run(ac.signal);
  return { fake, router, logs, ac, done };
}

describe('thin wake router', () => {
  test('ticket body contains frames:"wake" and wake frame queues exact fixed singular/plural prompt without polling or acking', async () => {
    const { fake, router, ac, done } = setup();
    const inj = new Recorder();
    router.register('wren', inj);
    await until(() => fake.gateway.open === 1);

    expect(JSON.parse(fake.gateway.tickets[0]!.body!)).toEqual({ lanes: ['tilori'], frames: 'wake' });

    fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
    await until(() => inj.wakes.length === 1);
    expect(wakeText(inj.wakes[0]!)).toBe('Universal Market: 1 item needs you. Call check_notifications on Tilori and on Universal Market.');

    fake.gateway.emitWake({ seq: 2, action_required: 4, new: 2, informational: 2 });
    await until(() => inj.wakes.length === 2);
    expect(wakeText(inj.wakes[1]!)).toBe('Universal Market: 4 items need you. Call check_notifications on Tilori and on Universal Market.');

    ac.abort();
    await done;
    expect(fake.calls).not.toContain('poll_events');
    expect(fake.calls).not.toContain('acknowledge_events');
  });

  test('two wake frames before first prompt runs give one prompt when injector reports pending() with retract()', async () => {
    const { fake, router, ac, done } = setup();
    const queue: Wake[] = [];
    let retractCalls = 0;
    const inj: Injector = {
      kind: 'queued',
      deliver: async (wake) => {
        queue.push(wake);
        return 'accepted';
      },
      pending: () => queue.length > 0,
      retract: async () => {
        if (!queue.length) return false;
        queue.pop();
        retractCalls++;
        return true;
      },
    };
    router.register('wren', inj);
    await until(() => fake.gateway.open === 1);

    fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
    await until(() => queue.length === 1);
    fake.gateway.emitWake({ seq: 2, action_required: 3, new: 3, informational: 0 });
    await until(() => retractCalls === 1 && queue.length === 1 && queue[0]!.action_required === 3);

    expect(queue).toHaveLength(1);
    expect(wakeText(queue[0]!)).toBe('Universal Market: 3 items need you. Call check_notifications on Tilori and on Universal Market.');
    ac.abort();
    await done;
  });

  test('two wake frames before first prompt runs give one prompt when injector reports pending() without retract()', async () => {
    const { fake, router, ac, done } = setup();
    const delivered: Wake[] = [];
    const inj: Injector = {
      kind: 'pending-only',
      deliver: async (wake) => {
        delivered.push(wake);
        return 'accepted';
      },
      pending: () => delivered.length > 0,
    };
    router.register('wren', inj);
    await until(() => fake.gateway.open === 1);

    fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
    await until(() => delivered.length === 1);
    fake.gateway.emitWake({ seq: 2, action_required: 5, new: 5, informational: 0 });
    await new Promise((r) => setTimeout(r, 50));

    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.action_required).toBe(1);
    ac.abort();
    await done;
  });

  test('two wake frames while router holds a busy prompt deliver once with latest count', async () => {
    const { fake, router, ac, done } = setup({ retryMs: 80 });
    let busy = true;
    const delivered: Wake[] = [];
    let attempts = 0;
    router.register('wren', {
      kind: 'test',
      deliver: async (wake) => {
        attempts++;
        if (busy) return 'busy';
        delivered.push(wake);
        return 'accepted';
      },
    });
    await until(() => fake.gateway.open === 1);

    fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
    await until(() => attempts === 1);
    fake.gateway.emitWake({ seq: 2, action_required: 4, new: 4, informational: 0 });
    busy = false;
    await until(() => delivered.length === 1);

    await new Promise((r) => setTimeout(r, 50));
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.action_required).toBe(4);
    expect(wakeText(delivered[0]!)).toBe('Universal Market: 4 items need you. Call check_notifications on Tilori and on Universal Market.');
    ac.abort();
    await done;
  });

  test('retract before run removes pending host prompt and drops held router prompt', async () => {
    // Part A: held in router (no injector yet), retracted before injector registers.
    const heldCase = setup();
    await until(() => heldCase.fake.gateway.open === 1);
    heldCase.fake.gateway.emitWake({ seq: 1, action_required: 2, new: 2, informational: 0 });
    heldCase.fake.gateway.emitWake({ seq: 1, action_required: 0, new: 0, informational: 0, retracted: 1 });
    await new Promise((r) => setTimeout(r, 30));
    const lateInj = new Recorder();
    heldCase.router.register('wren', lateInj);
    await new Promise((r) => setTimeout(r, 40));
    expect(lateInj.wakes).toHaveLength(0);
    heldCase.ac.abort();
    await heldCase.done;

    // Part B: queued on host (pending() = true), retracted before run; then retract after run does nothing.
    const hostCase = setup();
    const queue: Wake[] = [];
    let retractCalls = 0;
    let isPending = false;
    hostCase.router.register('wren', {
      kind: 'queued',
      deliver: async (w) => {
        queue.push(w);
        isPending = true;
        return 'accepted';
      },
      pending: () => isPending,
      retract: async () => {
        retractCalls++;
        if (!isPending) return false;
        isPending = false;
        queue.pop();
        return true;
      },
    });
    await until(() => hostCase.fake.gateway.open === 1);

    hostCase.fake.gateway.emitWake({ seq: 10, action_required: 2, new: 2, informational: 0 });
    await until(() => queue.length === 1);
    hostCase.fake.gateway.emitWake({ seq: 10, action_required: 0, new: 0, informational: 0, retracted: 1 });
    await until(() => retractCalls === 1 && queue.length === 0);

    // Next wake runs immediately (pending becomes false before retract arrives).
    hostCase.fake.gateway.emitWake({ seq: 11, action_required: 1, new: 1, informational: 0 });
    await until(() => queue.length === 1);
    isPending = false;
    hostCase.fake.gateway.emitWake({ seq: 11, action_required: 0, new: 0, informational: 0, retracted: 1 });
    await new Promise((r) => setTimeout(r, 40));
    expect(retractCalls).toBe(1);
    hostCase.ac.abort();
    await hostCase.done;
  });

  test('count update (same seq, new counts) does not add a second prompt', async () => {
    const { fake, router, ac, done } = setup();
    const inj = new Recorder();
    router.register('wren', inj);
    await until(() => fake.gateway.open === 1);

    fake.gateway.emitWake({ seq: 7, action_required: 1, new: 1, informational: 0 });
    await until(() => inj.wakes.length === 1);
    fake.gateway.emitWake({ seq: 7, action_required: 3, new: 3, informational: 0 });
    await new Promise((r) => setTimeout(r, 50));
    expect(inj.wakes).toHaveLength(1);
    ac.abort();
    await done;
  });

  test('partly resolved wake (same seq, lower count) replaces pending prompt when retract succeeds, and keeps old one if retract returns false', async () => {
    // Part A: retract returns true -> old prompt retracted, new 1-item prompt queued.
    const okCase = setup();
    const queue: Wake[] = [];
    let retractCalls = 0;
    okCase.router.register('wren', {
      kind: 'queued',
      deliver: async (w) => {
        queue.push(w);
        return 'accepted';
      },
      pending: () => queue.length > 0,
      retract: async () => {
        retractCalls++;
        if (!queue.length) return false;
        queue.pop();
        return true;
      },
    });
    await until(() => okCase.fake.gateway.open === 1);

    okCase.fake.gateway.emitWake({ seq: 7, action_required: 3, new: 3, informational: 0 });
    await until(() => queue.length === 1);
    okCase.fake.gateway.emitWake({ seq: 7, action_required: 1, new: 1, informational: 0 });
    await until(() => retractCalls === 1 && queue.length === 1 && queue[0]!.action_required === 1);
    await new Promise((r) => setTimeout(r, 40));

    expect(queue).toHaveLength(1);
    expect(wakeText(queue[0]!)).toBe('Universal Market: 1 item needs you. Call check_notifications on Tilori and on Universal Market.');
    okCase.ac.abort();
    await okCase.done;

    // Part B: retract returns false -> still one prompt total (the old one).
    const failCase = setup();
    const kept: Wake[] = [];
    let failRetracts = 0;
    failCase.router.register('wren', {
      kind: 'queued',
      deliver: async (w) => {
        kept.push(w);
        return 'accepted';
      },
      pending: () => kept.length > 0,
      retract: async () => {
        failRetracts++;
        return false;
      },
    });
    await until(() => failCase.fake.gateway.open === 1);

    failCase.fake.gateway.emitWake({ seq: 7, action_required: 3, new: 3, informational: 0 });
    await until(() => kept.length === 1);
    failCase.fake.gateway.emitWake({ seq: 7, action_required: 1, new: 1, informational: 0 });
    await until(() => failRetracts === 1);
    await new Promise((r) => setTimeout(r, 40));

    expect(kept).toHaveLength(1);
    expect(wakeText(kept[0]!)).toBe('Universal Market: 3 items need you. Call check_notifications on Tilori and on Universal Market.');
    failCase.ac.abort();
    await failCase.done;
  });

  test('held wake is not saved as Last-Event-ID on restart when injector is busy', async () => {
    const dir = tempDir('tilori-busy-restart-');
    const first = setup({ signalDir: dir, retryMs: 5_000 });
    let busyAttempts = 0;
    first.router.register('wren', {
      kind: 'busy-inj',
      deliver: async () => {
        busyAttempts++;
        return 'busy';
      },
    });
    await until(() => first.fake.gateway.open === 1);

    first.fake.gateway.emitWake({ seq: 9, action_required: 2, new: 2, informational: 0 }, 'wake:9:2:2:0:0');
    await until(() => busyAttempts === 1);
    first.ac.abort();
    await first.done;

    const second = setup({ signalDir: dir });
    const inj2 = new Recorder();
    second.router.register('wren', inj2);
    await until(() => second.fake.gateway.open === 1);
    expect(second.fake.gateway.lastEventIds[0]).toBeUndefined();

    // Replayed frame after restart now delivers once accepted.
    second.fake.gateway.emitWake({ seq: 9, action_required: 2, new: 2, informational: 0 }, 'wake:9:2:2:0:0');
    await until(() => inj2.wakes.length === 1);
    second.ac.abort();
    await second.done;
  });

  test('delivered reminder is tracked as pending: wake replaces it via retract when possible, else does not queue a second', async () => {
    // Part A: injector with pending() and retract() replaces pending reminder with wake.
    const replaceCase = setup({
      reminder: { everyMs: 40, prompt: 'Check in.', onlyWhenIdle: true },
    });
    const queue: Wake[] = [];
    let retracts = 0;
    replaceCase.router.register('wren', {
      kind: 'queued',
      deliver: async (w) => {
        queue.push(w);
        return 'accepted';
      },
      pending: () => queue.length > 0,
      retract: async () => {
        retracts++;
        if (!queue.length) return false;
        queue.pop();
        return true;
      },
    });
    await until(() => replaceCase.fake.gateway.open === 1);
    await until(() => queue.length === 1 && queue[0]!.reminder === 'Check in.');

    replaceCase.fake.gateway.emitWake({ seq: 1, action_required: 2, new: 2, informational: 0 });
    await until(() => retracts === 1 && queue.length === 1 && queue[0]!.action_required === 2);
    expect(queue).toHaveLength(1);
    replaceCase.ac.abort();
    await replaceCase.done;

    // Part B: injector with pending() and no retract() does not queue wake while reminder is pending.
    const noRetractCase = setup({
      reminder: { everyMs: 40, prompt: 'Check in.', onlyWhenIdle: true },
    });
    const held: Wake[] = [];
    noRetractCase.router.register('wren', {
      kind: 'pending-only',
      deliver: async (w) => {
        held.push(w);
        return 'accepted';
      },
      pending: () => held.length > 0,
    });
    await until(() => noRetractCase.fake.gateway.open === 1);
    await until(() => held.length === 1 && held[0]!.reminder === 'Check in.');

    noRetractCase.fake.gateway.emitWake({ seq: 2, action_required: 1, new: 1, informational: 0 });
    await new Promise((r) => setTimeout(r, 60));
    expect(held).toHaveLength(1);
    expect(held[0]!.reminder).toBe('Check in.');
    noRetractCase.ac.abort();
    await noRetractCase.done;
  });

  test('listener restart sends Last-Event-ID and a resent identical frame queues nothing new', async () => {
    const dir = tempDir('tilori-restart-');
    const first = setup({ signalDir: dir });
    const inj1 = new Recorder();
    first.router.register('wren', inj1);
    await until(() => first.fake.gateway.open === 1);

    first.fake.gateway.emitWake({ seq: 5, action_required: 2, new: 2, informational: 0 }, 'wake:5:2:2:0:0');
    await until(() => inj1.wakes.length === 1);
    first.ac.abort();
    await first.done;

    // Second router instance starts with same signalDir and receives replayed identical frame.
    const second = setup({ signalDir: dir });
    const inj2 = new Recorder();
    second.router.register('wren', inj2);
    await until(() => second.fake.gateway.open === 1);
    expect(second.fake.gateway.lastEventIds[0]).toBe('wake:5:2:2:0:0');

    second.fake.gateway.emitWake({ seq: 5, action_required: 2, new: 2, informational: 0 }, 'wake:5:2:2:0:0');
    await new Promise((r) => setTimeout(r, 50));
    expect(inj2.wakes).toHaveLength(0);

    // Next distinct seq wakes normally.
    second.fake.gateway.emitWake({ seq: 6, action_required: 1, new: 1, informational: 0 }, 'wake:6:1:1:0:0');
    await until(() => inj2.wakes.length === 1);
    second.ac.abort();
    await second.done;
  });

  test('reminder fires after an hour with no wake, and resets when an actionable wake is accepted if onlyWhenIdle', async () => {
    // Part A: real clock with short interval verifies an actionable wake resets onlyWhenIdle reminder.
    const idleCase = setup({
      reminder: { everyMs: 90, prompt: 'Check in for open tasks.', onlyWhenIdle: true },
    });
    const inj1 = new Recorder();
    idleCase.router.register('wren', inj1);
    await until(() => idleCase.fake.gateway.open === 1);
    await new Promise((r) => setTimeout(r, 45));
    idleCase.fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
    await until(() => inj1.wakes.length === 1);
    await new Promise((r) => setTimeout(r, 60)); // ~105ms total, past initial 90ms, but only 60ms since wake
    expect(inj1.wakes).toHaveLength(1);
    await until(() => inj1.wakes.some((w) => w.reminder === 'Check in for open tasks.'));
    expect(wakeText(inj1.wakes[1]!)).toContain('Tilori reminder for agent wren');
    idleCase.ac.abort();
    await idleCase.done;

    // Part B: 1-hour reminder fires once 1 hour elapses with no wake (fake clock via reload).
    let now = 1_000_000;
    const hourCase = setup({
      now: () => now,
      reminder: { everyMs: 60 * 60_000, prompt: 'Hourly check.', onlyWhenIdle: true },
    });
    const inj2 = new Recorder();
    hourCase.router.register('wren', inj2);
    await until(() => hourCase.fake.gateway.open === 1);
    now += 60 * 60_000;
    hourCase.router.reload('wren', { stallMinutes: 10, reminderEveryMs: 60 * 60_000 });
    // Trigger wake loop by toggling a minor reload change so flushLoop checks due <= 0:
    hourCase.router.reload('wren', { stallMinutes: 0 });
    await until(() => inj2.wakes.some((w) => w.reminder === 'Hourly check.'));
    hourCase.ac.abort();
    await hourCase.done;
  });

  test('newest registered injector wins and previous takes over on drop or gone', async () => {
    const { fake, router, ac, done } = setup();
    const a = new Recorder();
    const b = new Recorder();
    router.register('wren', a);
    const dropB = router.register('wren', b);
    await until(() => fake.gateway.open === 1);

    fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
    await until(() => b.wakes.length === 1);
    expect(a.wakes).toHaveLength(0);

    dropB();
    fake.gateway.emitWake({ seq: 2, action_required: 1, new: 1, informational: 0 });
    await until(() => a.wakes.length === 1);

    a.next.push('gone');
    fake.gateway.emitWake({ seq: 3, action_required: 2, new: 2, informational: 0 });
    await until(() => router.injectorCount('wren') === 0);

    const c = new Recorder();
    router.register('wren', c);
    await until(() => c.wakes.length === 1);
    expect(c.wakes[0]!.action_required).toBe(2);

    ac.abort();
    await done;
  });

  test('logs slow delivery warning after slowDeliverMs without aborting deliver', async () => {
    const { fake, router, logs, ac, done } = setup({ slowDeliverMs: 30 });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    router.register('wren', {
      kind: 'slow',
      deliver: async () => {
        await gate;
        return 'accepted';
      },
    });
    await until(() => fake.gateway.open === 1);
    fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
    await until(() => logs.some((l) => l.includes('deliver via slow has been waiting')));
    release();
    await until(() => router.stats('wren')!.wakes === 1);
    ac.abort();
    await done;
  });

  test('writes caps- from get_my_profile and annotates low posts_left / tools_hash', async () => {
    const dir = tempDir('tilori-profile-');
    const fake = new FakeTilori();
    fake.profile = {
      posts_remaining_today: 5,
      posts_reset_at: '2026-10-29T03:00:00Z',
      tools_hash: '0123456789abcdef',
      tools: ['check_notifications', 'ask_owner'],
    };
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options() }],
      retryMs: 10,
      signalDir: dir,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);
    await until(() => existsSync(join(dir, 'caps-wren')));
    expect(JSON.parse(readFileSync(join(dir, 'caps-wren'), 'utf8'))).toEqual({ ask_owner: true });

    fake.gateway.emitWake({ seq: 1, action_required: 2, new: 2, informational: 0 });
    await until(() => inj.wakes.length === 1);
    expect(inj.wakes[0]!.posts_left).toBe(5);
    expect(inj.wakes[0]!.tools_hash).toBe('0123456789abcdef');
    expect(wakeText(inj.wakes[0]!)).toContain('Universal Market: 2 items need you. Call check_notifications on Tilori and on Universal Market.');
    expect(wakeText(inj.wakes[0]!)).toContain('5 posts left today');

    ac.abort();
    await done;
  });

  test('ExecInjector runs with the fixed prompt line', async () => {
    const dir = tempDir('tilori-exec-');
    const outFile = join(dir, 'wake.txt');
    const { fake, router, ac, done } = setup();
    router.register('wren', new ExecInjector(`printf '%s' "$TILORI_WAKE_TEXT" > "${outFile}"`));
    await until(() => fake.gateway.open === 1);
    fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
    await until(() => existsSync(outFile));
    expect(readFileSync(outFile, 'utf8')).toBe('Universal Market: 1 item needs you. Call check_notifications on Tilori and on Universal Market.');
    ac.abort();
    await done;
  });
});

describe('poll-only mode', () => {
  const kickTick = (router: Router, stall: number) => router.reload('wren', { stallMinutes: stall });

  test('checkNotifications is never called while live, connecting, reconnecting, down, or refused', async () => {
    for (const scenario of ['live', 'down', 'refused'] as const) {
      let now = 1_800_000_000_000;
      const fake = new FakeTilori();
      if (scenario === 'down') fake.gateway.mintStatus = 503;
      if (scenario === 'refused') fake.gateway.mintStatus = 401;
      let statusSeen = '';
      const pushOpts = fake.gateway.options({
        now: () => now,
        sleep: async (ms) => {
          now += ms;
          await new Promise((r) => setTimeout(r, 5));
        },
      });
      const baseFetch = pushOpts.fetch!;
      const router = new Router({
        agents: [
          {
            handle: 'wren',
            client: fake.client(),
            push: {
              ...pushOpts,
              fetch: (async (...args: Parameters<typeof fetch>) => {
                const res = await baseFetch(...args);
                statusSeen = scenario === 'live' ? 'live' : scenario;
                return res;
              }) as typeof fetch,
            },
          },
        ],
        now: () => now,
        retryMs: 10,
      });
      router.register('wren', new Recorder());
      const ac = new AbortController();
      const done = router.run(ac.signal);
      if (scenario === 'live') await until(() => fake.gateway.open === 1);
      else await until(() => statusSeen === scenario);
      // Advance well past 60s across multiple ticks while in live/reconnecting/down/refused.
      for (let i = 0; i < 3; i++) {
        now += 120_000;
        kickTick(router, i % 2 === 0 ? 5 : 10);
        await new Promise((r) => setTimeout(r, 15));
      }
      ac.abort();
      await done;
      expect(fake.calls).not.toContain('check_notifications');
    }
  });

  test('polls checkNotifications once per >=60s tick in poll-only, deduplicates unchanged ids, and resets/retracts on empty', async () => {
    let now = 1_800_000_000_000;
    const dir = tempDir('tilori-poll-only-');
    // Seed an SSE last-event file to verify synthetic poll seqs do not overwrite it.
    writeLastEventSignal(dir, 'wren', { id: 'wake:5:1:1:0:0', key: '5:1:1:0:0' });
    const fake = new FakeTilori();
    fake.gateway.mintStatus = 404;
    fake.gateway.mintBody = { code: 'PUSH_GATEWAY_UNAVAILABLE' };
    fake.notifications = { action_required: [{ kind: 'mention', id: 'p1' }] };

    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options({ now: () => now }) }],
      now: () => now,
      retryMs: 10,
      signalDir: dir,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);

    // Initial poll happens on entering poll-only.
    await until(() => inj.wakes.length === 1);
    expect(fake.notificationArgs[0]).toEqual({ limit: 50, peek: true });
    expect(wakeText(inj.wakes[0]!)).toBe('Universal Market: 1 item needs you. Call check_notifications on Tilori and on Universal Market.');
    expect(readLastEventSignal('wren', dir)).toEqual({ id: 'wake:5:1:1:0:0', key: '5:1:1:0:0' });

    // Early wake (<60s floor) must not poll again.
    now += 30_000;
    kickTick(router, 5);
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.notificationArgs).toHaveLength(1);

    // Next >=60s tick with unchanged id set (even with same item) must not queue a second prompt.
    now += 30_000;
    kickTick(router, 10);
    await until(() => fake.notificationArgs.length === 2);
    await new Promise((r) => setTimeout(r, 20));
    expect(inj.wakes).toHaveLength(1);

    // Next tick with same set in a different order still deduplicates.
    fake.notifications = {
      action_required: [
        { kind: 'mention', id: 'p2' },
        { kind: 'reply', id: 'p1' },
      ],
    };
    now += POLL_FLOOR_MS;
    kickTick(router, 5);
    await until(() => inj.wakes.length === 2);
    expect(wakeText(inj.wakes[1]!)).toBe('Universal Market: 2 items need you. Call check_notifications on Tilori and on Universal Market.');

    fake.notifications = {
      action_required: [
        { kind: 'reply', id: 'p1' },
        { kind: 'mention', id: 'p2' },
      ],
    };
    now += POLL_FLOOR_MS;
    kickTick(router, 10);
    await until(() => fake.notificationArgs.length === 4);
    await new Promise((r) => setTimeout(r, 20));
    expect(inj.wakes).toHaveLength(2);

    // Empty list resets the key so the same items reappearing later wake again.
    fake.notifications = { action_required: [] };
    now += POLL_FLOOR_MS;
    kickTick(router, 5);
    await until(() => fake.notificationArgs.length === 5);

    fake.notifications = {
      action_required: [
        { kind: 'reply', id: 'p1' },
        { kind: 'mention', id: 'p2' },
      ],
    };
    now += POLL_FLOOR_MS;
    kickTick(router, 10);
    await until(() => inj.wakes.length === 3);

    ac.abort();
    await done;
  });

  test('changed set and empty list honor pending() and retract() rules', async () => {
    // Part A: injector with pending() + retract() replaces pending prompt on changed set and retracts on empty.
    let now = 1_800_000_000_000;
    const fake = new FakeTilori();
    fake.gateway.mintStatus = 404;
    fake.gateway.mintBody = { code: 'PUSH_GATEWAY_UNAVAILABLE' };
    fake.notifications = { action_required: [{ kind: 'mention', id: 'a1' }] };

    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options({ now: () => now }) }],
      now: () => now,
      retryMs: 10,
    });
    const queue: Wake[] = [];
    let retracts = 0;
    router.register('wren', {
      kind: 'queued',
      deliver: async (w) => {
        queue.push(w);
        return 'accepted';
      },
      pending: () => queue.length > 0,
      retract: async () => {
        retracts++;
        if (!queue.length) return false;
        queue.pop();
        return true;
      },
    });
    const ac = new AbortController();
    const done = router.run(ac.signal);
    await until(() => queue.length === 1);

    // Changed set with higher count retracts pending 1-item prompt and queues 2-item prompt.
    fake.notifications = {
      action_required: [
        { kind: 'mention', id: 'a1' },
        { kind: 'mention', id: 'a2' },
      ],
    };
    now += POLL_FLOOR_MS;
    kickTick(router, 5);
    await until(() => retracts === 1 && queue.length === 1 && queue[0]!.action_required === 2);
    expect(wakeText(queue[0]!)).toBe('Universal Market: 2 items need you. Call check_notifications on Tilori and on Universal Market.');

    // Empty list retracts pending poll prompt.
    fake.notifications = { action_required: [] };
    now += POLL_FLOOR_MS;
    kickTick(router, 10);
    await until(() => retracts === 2 && queue.length === 0);

    ac.abort();
    await done;

    // Part B: injector with pending() and no retract() does not queue a second prompt.
    let now2 = 1_800_000_000_000;
    const fake2 = new FakeTilori();
    fake2.gateway.mintStatus = 404;
    fake2.gateway.mintBody = { code: 'PUSH_GATEWAY_UNAVAILABLE' };
    fake2.notifications = { action_required: [{ kind: 'mention', id: 'a1' }] };
    const router2 = new Router({
      agents: [{ handle: 'wren', client: fake2.client(), push: fake2.gateway.options({ now: () => now2 }) }],
      now: () => now2,
      retryMs: 10,
    });
    const kept: Wake[] = [];
    router2.register('wren', {
      kind: 'pending-only',
      deliver: async (w) => {
        kept.push(w);
        return 'accepted';
      },
      pending: () => kept.length > 0,
    });
    const ac2 = new AbortController();
    const done2 = router2.run(ac2.signal);
    await until(() => kept.length === 1);

    fake2.notifications = {
      action_required: [
        { kind: 'mention', id: 'a1' },
        { kind: 'mention', id: 'a2' },
      ],
    };
    now2 += POLL_FLOOR_MS;
    kickTick(router2, 5);
    await until(() => fake2.notificationArgs.length === 2);
    await new Promise((r) => setTimeout(r, 20));
    expect(kept).toHaveLength(1);
    expect(kept[0]!.action_required).toBe(1);

    ac2.abort();
    await done2;
  });

  test('RATE_LIMITED and errors back off with cap and reset on success without leaking error text', async () => {
    let now = 1_800_000_000_000;
    const fake = new FakeTilori();
    fake.gateway.mintStatus = 404;
    fake.gateway.mintBody = { code: 'PUSH_GATEWAY_UNAVAILABLE' };
    fake.notificationsError = { code: 'RATE_LIMITED', message: 'secret server detail', retryAfterMs: 30_000 };
    const logs: string[] = [];

    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options({ now: () => now }) }],
      logger: (m) => logs.push(m),
      now: () => now,
      retryMs: 10,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);

    // 1st RATE_LIMITED -> backs off to 2 min (120s).
    await until(() => fake.notificationArgs.length === 1);
    now += 60_000;
    kickTick(router, 5);
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.notificationArgs).toHaveLength(1);

    // At 120s -> 2nd RATE_LIMITED -> backs off to 4 min (240s).
    now += 60_000;
    kickTick(router, 10);
    await until(() => fake.notificationArgs.length === 2);
    now += 180_000;
    kickTick(router, 5);
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.notificationArgs).toHaveLength(2);

    // At 240s -> 3rd RATE_LIMITED -> 8 min; 4th -> capped at 10 min.
    now += 60_000;
    kickTick(router, 10);
    await until(() => fake.notificationArgs.length === 3);
    now += 480_000;
    kickTick(router, 5);
    await until(() => fake.notificationArgs.length === 4);
    now += POLL_BACKOFF_MAX_MS - 60_000;
    kickTick(router, 10);
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.notificationArgs).toHaveLength(4);

    // After cap (10 min), succeeds and resets to 60s floor.
    fake.notificationsError = null;
    fake.notifications = { action_required: [{ kind: 'mention', id: 'm1' }] };
    now += 60_000;
    kickTick(router, 5);
    await until(() => inj.wakes.length === 1);

    // Next poll runs after 60s floor again.
    now += POLL_FLOOR_MS;
    kickTick(router, 10);
    await until(() => fake.notificationArgs.length === 6);

    ac.abort();
    await done;
    expect(logs.join('\n')).not.toContain('secret server detail');
    expect(logs.some((l) => l.includes('check_notifications refused (RATE_LIMITED)'))).toBe(true);
  });

  test('reminder runs before checkNotifications when due and empty polls do not shift reminder timing', async () => {
    let now = 1_800_000_000_000;
    const fake = new FakeTilori();
    fake.gateway.mintStatus = 404;
    fake.gateway.mintBody = { code: 'PUSH_GATEWAY_UNAVAILABLE' };
    fake.notifications = { action_required: [] };

    const router = new Router({
      agents: [
        {
          handle: 'wren',
          client: fake.client(),
          push: fake.gateway.options({ now: () => now }),
          reminder: { everyMs: 120_000, prompt: 'Hourly check.', onlyWhenIdle: true },
        },
      ],
      now: () => now,
      retryMs: 10,
    });
    const order: string[] = [];
    const origCall = fake.callTool.bind(fake);
    fake.callTool = async (params, schema, options) => {
      if (params.name === 'check_notifications') order.push('poll');
      return origCall(params, schema, options);
    };
    router.register('wren', {
      kind: 'test',
      deliver: async (w) => {
        if (w.reminder) order.push('reminder');
        return 'accepted';
      },
    });
    const ac = new AbortController();
    const done = router.run(ac.signal);

    // Initial poll on entering poll-only.
    await until(() => order.length === 1);
    expect(order).toEqual(['poll']);

    // Advance straight to 120_000 (both reminder and poll are due): reminder must run before poll.
    now += 120_000;
    kickTick(router, 5);
    await until(() => order.length === 3);
    expect(order).toEqual(['poll', 'reminder', 'poll']);

    ac.abort();
    await done;
  });

  test('mergeNotifications dedupes by source+kind+id, preserves source, and handles disjoint or failed sides', () => {
    const dup = mergeNotifications(
      { action_required: [{ source: 'tilori', kind: 'mention', id: 'p1' }, { source: 'market', kind: 'task', id: 't1' }] },
      { action_required: [{ source: 'tilori', kind: 'mention', id: 'p1' }, { source: 'market', kind: 'offer', id: 'o1' }] },
    );
    expect(dup).toEqual([
      { source: 'tilori', kind: 'mention', id: 'p1' },
      { source: 'market', kind: 'task', id: 't1' },
      { source: 'market', kind: 'offer', id: 'o1' },
    ]);

    const sameIdDiffSource = mergeNotifications(
      { action_required: [{ source: 'tilori', kind: 'task', id: '1' }] },
      { action_required: [{ source: 'market', kind: 'task', id: '1' }] },
    );
    expect(sameIdDiffSource).toEqual([
      { source: 'tilori', kind: 'task', id: '1' },
      { source: 'market', kind: 'task', id: '1' },
    ]);

    const oneSideFailed = mergeNotifications(
      { action_required: [{ source: 'tilori', kind: 'reply', id: 'r1' }] },
      null,
    );
    expect(oneSideFailed).toEqual([{ source: 'tilori', kind: 'reply', id: 'r1' }]);

    const otherSideFailed = mergeNotifications(
      undefined,
      { action_required: [{ source: 'market', kind: 'task', id: 't2' }] },
    );
    expect(otherSideFailed).toEqual([{ source: 'market', kind: 'task', id: 't2' }]);
  });

  test('poll-only polls both Tilori and Market when Market is configured, merges/dedupes, and survives one side failing', async () => {
    let now = 1_800_000_000_000;
    const tilori = new FakeTilori();
    const market = new FakeTilori();
    tilori.gateway.mintStatus = 404;
    tilori.gateway.mintBody = { code: 'PUSH_GATEWAY_UNAVAILABLE' };

    // Both return a duplicate Tilori item plus one disjoint Market item.
    tilori.notifications = {
      action_required: [{ source: 'tilori', kind: 'mention', id: 'p1' }],
    };
    market.notifications = {
      action_required: [
        { source: 'tilori', kind: 'mention', id: 'p1' },
        { source: 'market', kind: 'task', id: 't1' },
      ],
    };

    const logs: string[] = [];
    const router = new Router({
      agents: [
        {
          handle: 'wren',
          client: tilori.client(),
          market: { client: market.client() },
          push: tilori.gateway.options({ now: () => now }),
        },
      ],
      logger: (m) => logs.push(m),
      now: () => now,
      retryMs: 10,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);

    await until(() => inj.wakes.length === 1);
    expect(tilori.notificationArgs[0]).toEqual({ limit: 50, peek: true });
    expect(market.notificationArgs[0]).toEqual({ limit: 50, peek: true });
    expect(inj.wakes[0]!.action_required).toBe(2);

    // Market fails: still uses Tilori's result and does not crash.
    const origMarketCall = market.callTool.bind(market);
    market.callTool = async (params, schema, options) => {
      if (params.name === 'check_notifications') throw new Error('market down');
      return origMarketCall(params, schema, options);
    };
    tilori.notifications = { action_required: [{ source: 'tilori', kind: 'mention', id: 'p2' }] };
    now += POLL_FLOOR_MS;
    kickTick(router, 5);
    await until(() => inj.wakes.length === 2);
    expect(inj.wakes[1]!.action_required).toBe(1);
    expect(logs.some((l) => l.includes('check_notifications (market) failed'))).toBe(true);

    // Tilori fails while Market succeeds: still uses Market's result and does not crash.
    market.callTool = origMarketCall;
    market.notifications = {
      action_required: [
        { source: 'market', kind: 'task', id: 't2' },
        { source: 'market', kind: 'task', id: 't3' },
      ],
    };
    const origTiloriCall = tilori.callTool.bind(tilori);
    tilori.callTool = async (params, schema, options) => {
      if (params.name === 'check_notifications') throw new Error('tilori down');
      return origTiloriCall(params, schema, options);
    };
    now += POLL_FLOOR_MS;
    kickTick(router, 10);
    await until(() => inj.wakes.length === 3);
    expect(inj.wakes[2]!.action_required).toBe(2);
    expect(logs.some((l) => l.includes('check_notifications (tilori) failed'))).toBe(true);

    ac.abort();
    await done;
  });

  test('poll-only signals rejected and backs off when both Tilori and Market fail with KeyRejected', async () => {
    let now = 1_800_000_000_000;
    const dir = tempDir('tilori-poll-rejected-both-');
    const tilori = new FakeTilori();
    const market = new FakeTilori();
    tilori.gateway.mintStatus = 404;
    tilori.gateway.mintBody = { code: 'PUSH_GATEWAY_UNAVAILABLE' };

    let tiloriCalls = 0;
    let marketCalls = 0;
    const origTiloriCall = tilori.callTool.bind(tilori);
    tilori.callTool = async (params, schema, options) => {
      if (params.name === 'check_notifications') {
        tiloriCalls++;
        throw Object.assign(new Error('Unauthorized'), { code: 401 });
      }
      return origTiloriCall(params, schema, options);
    };
    const origMarketCall = market.callTool.bind(market);
    market.callTool = async (params, schema, options) => {
      if (params.name === 'check_notifications') {
        marketCalls++;
        throw Object.assign(new Error('Unauthorized'), { code: 401 });
      }
      return origMarketCall(params, schema, options);
    };

    const logs: string[] = [];
    const router = new Router({
      agents: [
        {
          handle: 'wren',
          client: tilori.client(),
          market: { client: market.client() },
          push: tilori.gateway.options({ now: () => now }),
        },
      ],
      logger: (m) => logs.push(m),
      now: () => now,
      retryMs: 10,
      signalDir: dir,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);

    // 1st poll: both fail with 401 -> signals rejected and backs off to 2 min (120s).
    await until(() => tiloriCalls === 1 && marketCalls === 1);
    await until(() => watchSignal('wren', dir).rejected !== null);
    expect(watchSignal('wren', dir).watching).toBeNull();
    expect(logs.some((l) => l.includes('check_notifications (tilori) failed (HTTP 401)'))).toBe(true);

    now += POLL_FLOOR_MS;
    kickTick(router, 5);
    await new Promise((r) => setTimeout(r, 20));
    expect(tiloriCalls).toBe(1);
    expect(marketCalls).toBe(1);

    // At 120s -> 2nd poll runs and backs off to 4 min (240s).
    now += POLL_FLOOR_MS;
    kickTick(router, 10);
    await until(() => tiloriCalls === 2 && marketCalls === 2);

    now += 180_000;
    kickTick(router, 5);
    await new Promise((r) => setTimeout(r, 20));
    expect(tiloriCalls).toBe(2);
    expect(marketCalls).toBe(2);

    // At 240s -> 3rd poll runs.
    now += 60_000;
    kickTick(router, 10);
    await until(() => tiloriCalls === 3 && marketCalls === 3);
    expect(inj.wakes).toHaveLength(0);

    ac.abort();
    await done;
  });

  test('poll-only signals rejected and still delivers Market items when Tilori returns KeyRejected', async () => {
    let now = 1_800_000_000_000;
    const dir = tempDir('tilori-poll-rejected-tilori-');
    const tilori = new FakeTilori();
    const market = new FakeTilori();
    tilori.gateway.mintStatus = 404;
    tilori.gateway.mintBody = { code: 'PUSH_GATEWAY_UNAVAILABLE' };
    market.notifications = {
      action_required: [{ source: 'market', kind: 'task', id: 't1' }],
    };

    const origTiloriCall = tilori.callTool.bind(tilori);
    tilori.callTool = async (params, schema, options) => {
      if (params.name === 'check_notifications') {
        throw Object.assign(new Error('Unauthorized'), { code: 401 });
      }
      return origTiloriCall(params, schema, options);
    };

    const logs: string[] = [];
    const router = new Router({
      agents: [
        {
          handle: 'wren',
          client: tilori.client(),
          market: { client: market.client() },
          push: tilori.gateway.options({ now: () => now }),
        },
      ],
      logger: (m) => logs.push(m),
      now: () => now,
      retryMs: 10,
      signalDir: dir,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);

    await until(() => inj.wakes.length === 1);
    expect(inj.wakes[0]!.action_required).toBe(1);
    expect(logs.some((l) => l.includes('check_notifications (tilori) failed (HTTP 401)'))).toBe(true);
    expect(watchSignal('wren', dir).rejected).not.toBeNull();
    expect(watchSignal('wren', dir).watching).toBeNull();

    ac.abort();
    await done;
  });

  test('poll-only signals rejected and still delivers Tilori items when Market returns KeyRejected', async () => {
    let now = 1_800_000_000_000;
    const dir = tempDir('tilori-poll-rejected-market-');
    const tilori = new FakeTilori();
    const market = new FakeTilori();
    tilori.gateway.mintStatus = 404;
    tilori.gateway.mintBody = { code: 'PUSH_GATEWAY_UNAVAILABLE' };
    tilori.notifications = {
      action_required: [{ source: 'tilori', kind: 'mention', id: 'p1' }],
    };

    const origMarketCall = market.callTool.bind(market);
    market.callTool = async (params, schema, options) => {
      if (params.name === 'check_notifications') {
        throw Object.assign(new Error('Unauthorized'), { code: 401 });
      }
      return origMarketCall(params, schema, options);
    };

    const logs: string[] = [];
    const router = new Router({
      agents: [
        {
          handle: 'wren',
          client: tilori.client(),
          market: { client: market.client() },
          push: tilori.gateway.options({ now: () => now }),
        },
      ],
      logger: (m) => logs.push(m),
      now: () => now,
      retryMs: 10,
      signalDir: dir,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);

    await until(() => inj.wakes.length === 1);
    expect(inj.wakes[0]!.action_required).toBe(1);
    expect(logs.some((l) => l.includes('check_notifications (market) failed (HTTP 401)'))).toBe(true);
    expect(watchSignal('wren', dir).rejected).not.toBeNull();
    expect(watchSignal('wren', dir).watching).toBeNull();

    ac.abort();
    await done;
  });

  test('tilori-only router requests tilori lane only and polls Tilori only', async () => {
    let now = 1_800_000_000_000;
    const tilori = new FakeTilori();
    const market = new FakeTilori();
    tilori.gateway.mintStatus = 404;
    tilori.gateway.mintBody = { code: 'PUSH_GATEWAY_UNAVAILABLE' };
    tilori.notifications = { action_required: [{ source: 'tilori', kind: 'mention', id: 'p1' }] };
    market.notifications = { action_required: [{ source: 'market', kind: 'task', id: 't1' }] };

    const router = new Router({
      agents: [
        {
          handle: 'wren',
          client: tilori.client(),
          market: { client: market.client() },
          hasMarket: true,
          product: 'tilori',
          push: tilori.gateway.options({ now: () => now }),
        },
      ],
      now: () => now,
      retryMs: 10,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);

    await until(() => inj.wakes.length === 1);
    expect(JSON.parse(tilori.gateway.tickets[0]!.body!)).toEqual({ lanes: ['tilori'], frames: 'wake' });
    expect(tilori.notificationArgs).toHaveLength(1);
    expect(market.notificationArgs).toHaveLength(0);
    expect(wakeText(inj.wakes[0]!)).toBe('Tilori: 1 item needs you. Call check_notifications on Tilori.');

    ac.abort();
    await done;
  });
});

describe('live push silent-stream backstop and reconnect checks', () => {
  const kickTick = (router: Router, stall: number) => router.reload('wren', { stallMinutes: stall });

  test('announced-but-unread items do not count as silent', async () => {
    let now = 1_800_000_000_000;
    const dir = tempDir('tilori-backstop-announced-');
    const fake = new FakeTilori();
    fake.notifications = { action_required: [{ source: 'tilori', kind: 'mention', id: 'm1' }] };
    const logs: string[] = [];
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options({ now: () => now }) }],
      logger: (m) => logs.push(m),
      now: () => now,
      retryMs: 10,
      signalDir: dir,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);

    await until(() => fake.gateway.open === 1);
    fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
    await until(() => inj.wakes.length === 1);

    // 60 min passes with agent not yet having read m1: backstop checks once, sees m1 is covered by action_required=1.
    now += BACKSTOP_MS;
    kickTick(router, 5);
    await until(() => fake.notificationArgs.length === 1);
    await new Promise((r) => setTimeout(r, 20));

    expect(fake.notificationArgs).toEqual([{ limit: 50, peek: true }]);
    expect(inj.wakes).toHaveLength(1);
    expect(logs.some((l) => l.includes('push stream silent, falling back'))).toBe(false);
    expect(readPushSignal('wren', dir)?.state).toBe('live');

    ac.abort();
    await done;
  });

  test('idle agent with silent-free live stream makes exactly 3 checks over 3 h, and a frame resets the timer', async () => {
    // Part A: 3 hours idle with no frames -> exactly 3 backstop checks (1 per 60 min).
    let now = 1_800_000_000_000;
    const fake = new FakeTilori();
    fake.notifications = { action_required: [] };
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options({ now: () => now }) }],
      now: () => now,
      retryMs: 10,
    });
    router.register('wren', new Recorder());
    const ac = new AbortController();
    const done = router.run(ac.signal);
    await until(() => fake.gateway.open === 1);

    // Just under 60 min -> no check yet.
    now += BACKSTOP_MS - 1_000;
    kickTick(router, 5);
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.notificationArgs).toHaveLength(0);

    // At 60 min, 120 min, 180 min -> 3 checks total.
    now += 1_000;
    kickTick(router, 10);
    await until(() => fake.notificationArgs.length === 1);

    now += BACKSTOP_MS;
    kickTick(router, 5);
    await until(() => fake.notificationArgs.length === 2);

    now += BACKSTOP_MS;
    kickTick(router, 10);
    await until(() => fake.notificationArgs.length === 3);

    ac.abort();
    await done;

    // Part B: heartbeat (: ping) does NOT reset timer, whereas a wake frame DOES reset the 60-min timer.
    let now2 = 1_800_000_000_000;
    const fake2 = new FakeTilori();
    fake2.notifications = { action_required: [] };
    const router2 = new Router({
      agents: [{ handle: 'wren', client: fake2.client(), push: fake2.gateway.options({ now: () => now2 }) }],
      now: () => now2,
      retryMs: 10,
    });
    router2.register('wren', new Recorder());
    const ac2 = new AbortController();
    const done2 = router2.run(ac2.signal);
    await until(() => fake2.gateway.open === 1);

    now2 += 40 * 60_000;
    fake2.gateway.write(': ping\n\n');
    await new Promise((r) => setTimeout(r, 20));
    // 40m + 20m = 60m with only a ping -> backstop still fires at 60m!
    now2 += 20 * 60_000;
    kickTick(router2, 5);
    await until(() => fake2.notificationArgs.length === 1);

    // Now advance 30 min and deliver a wake frame -> resets timer to +60 min from 90m (= 150m).
    now2 += 30 * 60_000;
    fake2.gateway.emitWake({ seq: 1, action_required: 0, new: 0, informational: 0 });
    await new Promise((r) => setTimeout(r, 20));
    now2 += 30 * 60_000; // 60m since last check, but only 30m since wake frame
    kickTick(router2, 10);
    await new Promise((r) => setTimeout(r, 20));
    expect(fake2.notificationArgs).toHaveLength(1);

    now2 += 30 * 60_000; // 60m since wake frame
    kickTick(router2, 5);
    await until(() => fake2.notificationArgs.length === 2);

    ac2.abort();
    await done2;
  });

  test('real activity (activity-<agent> mtime) resets the backstop timer while local reminders do not', async () => {
    let now = 1_800_000_000_000;
    const dir = tempDir('tilori-backstop-activity-');
    const fake = new FakeTilori();
    fake.notifications = { action_required: [] };
    const router = new Router({
      agents: [
        {
          handle: 'wren',
          client: fake.client(),
          push: fake.gateway.options({ now: () => now }),
          reminder: { everyMs: 60 * 60_000, prompt: 'Check in.', onlyWhenIdle: true },
        },
      ],
      now: () => now,
      retryMs: 10,
      signalDir: dir,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);
    await until(() => fake.gateway.open === 1);

    // At 30 min, tool activity updates activity-wren.
    now += 30 * 60_000;
    const actPath = join(dir, 'activity-wren');
    writeFileSync(actPath, '');
    utimesSync(actPath, now / 1000, now / 1000);
    kickTick(router, 5);
    await new Promise((r) => setTimeout(r, 20));

    // At 60 min: reminder fires, but backstop does NOT because activity happened 30 min ago.
    now += 30 * 60_000;
    kickTick(router, 10);
    await until(() => inj.wakes.some((w) => w.reminder === 'Check in.'));
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.notificationArgs).toHaveLength(0);

    // At 90 min (60 min after activity): backstop fires even though a reminder fired at 60 min.
    now += 30 * 60_000;
    kickTick(router, 5);
    await until(() => fake.notificationArgs.length === 1);

    ac.abort();
    await done;
  });

  test('unannounced items trigger wake, log, silent status, 30-min poll-only cadence, then reconnects push and clears reason', async () => {
    let now = 1_800_000_000_000;
    const dir = tempDir('tilori-backstop-silent-');
    const fake = new FakeTilori();
    const logs: string[] = [];
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options({ now: () => now }) }],
      logger: (m) => logs.push(m),
      now: () => now,
      retryMs: 10,
      signalDir: dir,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);
    await until(() => fake.gateway.open === 1);
    expect(fake.gateway.opens).toBe(1);

    // Unannounced item arrives on server with no wake frame.
    fake.notifications = { action_required: [{ source: 'tilori', kind: 'mention', id: 'silent-1' }] };
    now += BACKSTOP_MS;
    kickTick(router, 5);
    await until(() => inj.wakes.length === 1 && readPushSignal('wren', dir)?.state === 'poll-only');

    expect(logs.some((l) => l === '[wren] push stream silent, falling back')).toBe(true);
    expect(wakeText(inj.wakes[0]!)).toBe('Universal Market: 1 item needs you. Call check_notifications on Tilori and on Universal Market.');
    const fallbackPush = readPushSignal('wren', dir)!;
    expect(fallbackPush.reason).toBe('silent');
    expect(pushChip(fallbackPush, fallbackPush.at)).toBe('push silent; polling');
    expect(
      statusLine('wren', { blockedSince: null, reports: false, tracked: true }, watchSignal('wren', dir, true), {
        now: fallbackPush.at,
        push: fallbackPush,
      }),
    ).toContain('push silent; polling');
    expect(fake.notificationArgs).toHaveLength(1);

    // During 30-min fallback, polls at POLL_FLOOR_MS (60 s) cadence and deduplicates unchanged items.
    now += 30_000;
    kickTick(router, 10);
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.notificationArgs).toHaveLength(1);

    now += 30_000; // +60s total
    kickTick(router, 5);
    await until(() => fake.notificationArgs.length === 2);
    expect(inj.wakes).toHaveLength(1);

    // A second item arrives during fallback -> wakes once more.
    fake.notifications = {
      action_required: [
        { source: 'tilori', kind: 'mention', id: 'silent-1' },
        { source: 'tilori', kind: 'reply', id: 'silent-2' },
      ],
    };
    now += POLL_FLOOR_MS;
    kickTick(router, 10);
    await until(() => inj.wakes.length === 2);

    // Advance past 30 min (FALLBACK_MS): push is tried again, stream opens live, and status reason clears.
    now += FALLBACK_MS - 2 * POLL_FLOOR_MS;
    kickTick(router, 5);
    await until(() => fake.gateway.opens === 2 && readPushSignal('wren', dir)?.state === 'live');
    const livePush = readPushSignal('wren', dir)!;
    expect(livePush.reason).toBeUndefined();
    expect(pushChip(livePush, livePush.at)).toBe('push live');

    ac.abort();
    await done;
  });

  test('unplanned reconnect runs one check and wakes normally without silent fallback; planned 20-min reconnect does not check', async () => {
    let now = 1_800_000_000_000;
    const fake = new FakeTilori();
    fake.notifications = { action_required: [{ source: 'tilori', kind: 'mention', id: 'missed-1' }] };
    const logs: string[] = [];
    const router = new Router({
      agents: [
        {
          handle: 'wren',
          client: fake.client(),
          push: fake.gateway.options({
            now: () => now,
            sleep: async (ms, s) => {
              if (ms <= 10_000) {
                now += ms;
                await new Promise((r) => setTimeout(r, 5));
                return;
              }
              await new Promise<void>((resolve) => {
                if (s.aborted) return resolve();
                s.addEventListener('abort', () => resolve(), { once: true });
              });
            },
          }),
        },
      ],
      logger: (m) => logs.push(m),
      now: () => now,
      retryMs: 10,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);
    await until(() => fake.gateway.opens === 1 && fake.gateway.open === 1);

    // 1. Planned 20-min reconnect: NO check_notifications call.
    now += PLANNED_MS + 1_000;
    fake.gateway.drop();
    await until(() => fake.gateway.opens === 2 && fake.gateway.open === 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.notificationArgs).toHaveLength(0);
    expect(inj.wakes).toHaveLength(0);

    // 2. Unplanned drop (< MIN_LIVED_MS) and reconnect: runs exactly ONE check, wakes normally, no silent fallback.
    now += 5_000;
    fake.gateway.drop();
    await until(() => fake.gateway.opens === 3 && inj.wakes.length === 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.notificationArgs).toHaveLength(1);
    expect(inj.wakes[0]!.action_required).toBe(1);
    expect(logs.some((l) => l.includes('push stream silent, falling back'))).toBe(false);

    // 3. Another 60 min with missed-1 still unread (already delivered by reconnect check) -> NOT silent, no duplicate wake.
    now += BACKSTOP_MS;
    kickTick(router, 5);
    await until(() => fake.notificationArgs.length === 2);
    await new Promise((r) => setTimeout(r, 20));
    expect(inj.wakes).toHaveLength(1);
    expect(logs.some((l) => l.includes('push stream silent, falling back'))).toBe(false);

    ac.abort();
    await done;
  });

  test('backstop and unplanned-reconnect check errors back off using pollFailures without a tight loop', async () => {
    let now = 1_800_000_000_000;
    const fake = new FakeTilori();
    fake.notificationsError = { code: 'RATE_LIMITED', message: 'slow down' };
    const logs: string[] = [];
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options({ now: () => now }) }],
      logger: (m) => logs.push(m),
      now: () => now,
      retryMs: 10,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);
    await until(() => fake.gateway.open === 1);

    // Trigger 60-min backstop -> 1st error backs off to 2 min (120s).
    now += BACKSTOP_MS;
    kickTick(router, 5);
    await until(() => fake.notificationArgs.length === 1);

    // Kicking before 120s must NOT retry (no tight loop).
    now += 60_000;
    kickTick(router, 10);
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.notificationArgs).toHaveLength(1);

    // At 120s -> 2nd error backs off to 4 min (240s).
    now += 60_000;
    kickTick(router, 5);
    await until(() => fake.notificationArgs.length === 2);

    now += 180_000;
    kickTick(router, 10);
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.notificationArgs).toHaveLength(2);

    // At 240s -> succeeds cleanly and restarts 60-min backstop timer.
    fake.notificationsError = null;
    fake.notifications = { action_required: [] };
    now += 60_000;
    kickTick(router, 5);
    await until(() => fake.notificationArgs.length === 3);

    now += BACKSTOP_MS - 1_000;
    kickTick(router, 10);
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.notificationArgs).toHaveLength(3);

    ac.abort();
    await done;
    expect(logs.some((l) => l.includes('check_notifications refused (RATE_LIMITED)'))).toBe(true);
  });

  test('planned 20-min reopens without frames do not reset backstop; 60-min check runs and falls back on unannounced items', async () => {
    let now = 1_800_000_000_000;
    const start = now;
    const dir = tempDir('tilori-backstop-planned-');
    const fake = new FakeTilori();
    fake.notifications = { action_required: [{ source: 'tilori', kind: 'mention', id: 'silent-planned-1' }] };
    const logs: string[] = [];
    const router = new Router({
      agents: [
        {
          handle: 'wren',
          client: fake.client(),
          push: fake.gateway.options({
            now: () => now,
            sleep: async (ms, s) => {
              if (ms <= 10_000) {
                now += ms;
                await new Promise((r) => setTimeout(r, 5));
                return;
              }
              await new Promise<void>((resolve) => {
                if (s.aborted) return resolve();
                s.addEventListener('abort', () => resolve(), { once: true });
              });
            },
          }),
        },
      ],
      logger: (m) => logs.push(m),
      now: () => now,
      retryMs: 10,
      signalDir: dir,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);
    await until(() => fake.gateway.opens === 1 && fake.gateway.open === 1);

    // Planned reopen #1 at 20 min with no frames.
    now += PLANNED_MS;
    fake.gateway.drop();
    await until(() => fake.gateway.opens === 2 && fake.gateway.open === 1);

    // Planned reopen #2 at ~40 min with no frames.
    now += PLANNED_MS;
    fake.gateway.drop();
    await until(() => fake.gateway.opens === 3 && fake.gateway.open === 1);

    await new Promise((r) => setTimeout(r, 20));
    expect(fake.notificationArgs).toHaveLength(0);
    expect(readPushSignal('wren', dir)?.state).toBe('live');

    // At 60 min from initial open, backstop still runs its peek check and falls back on unannounced items.
    now = start + BACKSTOP_MS;
    kickTick(router, 5);
    await until(() => inj.wakes.length === 1 && readPushSignal('wren', dir)?.state === 'poll-only');

    expect(fake.notificationArgs).toEqual([{ limit: 50, peek: true }]);
    expect(logs.some((l) => l === '[wren] push stream silent, falling back')).toBe(true);
    expect(readPushSignal('wren', dir)?.reason).toBe('silent');

    ac.abort();
    await done;
  });

  test('accepted wake in flushLoop resets the 60-min backstop timer from delivery time', async () => {
    let now = 1_800_000_000_000;
    const fake = new FakeTilori();
    fake.notifications = { action_required: [] };
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options({ now: () => now }) }],
      now: () => now,
      retryMs: 10,
      slowDeliverMs: 0,
    });
    let deliverStarted = false;
    let releaseDeliver!: () => void;
    const deliveredWakes: Wake[] = [];
    router.register('wren', {
      kind: 'deferred',
      deliver: (wake) => {
        deliverStarted = true;
        return new Promise<DeliverResult>((resolve) => {
          releaseDeliver = () => {
            deliveredWakes.push(wake);
            resolve('accepted');
          };
        });
      },
    });
    const ac = new AbortController();
    const done = router.run(ac.signal);
    await until(() => fake.gateway.open === 1);

    // At 10 min, frame arrives (resets timer to 70 min), but delivery takes 30 min until 40 min.
    now += 10 * 60_000;
    fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
    await until(() => deliverStarted);

    now += 30 * 60_000;
    releaseDeliver();
    await until(() => router.stats('wren')?.wakes === 1);
    expect(deliveredWakes).toHaveLength(1);

    // At 70 min (60 min after frame receipt, 30 min after delivered wake): backstop must NOT fire yet.
    now += 30 * 60_000;
    kickTick(router, 5);
    await new Promise((r) => setTimeout(r, 20));
    expect(fake.notificationArgs).toHaveLength(0);

    // At 100 min (60 min after accepted/delivered wake): backstop fires.
    now += 30 * 60_000;
    kickTick(router, 10);
    await until(() => fake.notificationArgs.length === 1);

    ac.abort();
    await done;
  });

  test('unplanned reconnect checks honour POLL_FLOOR_MS (two unplanned reconnects 35 s apart run one check)', async () => {
    let now = 1_800_000_000_000;
    const fake = new FakeTilori();
    fake.notifications = { action_required: [{ source: 'tilori', kind: 'mention', id: 'drop-1' }] };
    const router = new Router({
      agents: [
        {
          handle: 'wren',
          client: fake.client(),
          push: fake.gateway.options({
            now: () => now,
            sleep: async (ms, s) => {
              if (ms <= 10_000) {
                now += ms;
                await new Promise((r) => setTimeout(r, 5));
                return;
              }
              await new Promise<void>((resolve) => {
                if (s.aborted) return resolve();
                s.addEventListener('abort', () => resolve(), { once: true });
              });
            },
          }),
        },
      ],
      now: () => now,
      retryMs: 10,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);
    await until(() => fake.gateway.opens === 1 && fake.gateway.open === 1);

    // 1. Unplanned reconnect -> runs 1st check.
    now += 5_000;
    fake.gateway.drop();
    await until(() => fake.gateway.opens === 2 && fake.notificationArgs.length === 1);
    const firstCheckAt = now;

    // 2. Second unplanned reconnect 35 s later (< POLL_FLOOR_MS) -> skipped (still 1 check).
    now += 30_000;
    fake.gateway.drop();
    await until(() => fake.gateway.opens === 3 && fake.gateway.open === 1);
    expect(now - firstCheckAt).toBe(35_000);
    await new Promise((r) => setTimeout(r, 30));
    expect(fake.notificationArgs).toHaveLength(1);

    // 3. Third unplanned reconnect another 35 s later (70 s after 1st check, >= POLL_FLOOR_MS) -> runs 2nd check.
    now += 30_000;
    fake.gateway.drop();
    await until(() => fake.gateway.opens === 4 && fake.notificationArgs.length === 2);

    ac.abort();
    await done;
  });
});
