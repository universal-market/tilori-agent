import './setup.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'bun:test';
import { ExecInjector } from '../src/injectors/exec.ts';
import { Router } from '../src/router.ts';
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
    expect(wakeText(inj.wakes[0]!)).toBe('Universal Market: 1 item needs you. Call check_notifications.');

    fake.gateway.emitWake({ seq: 2, action_required: 4, new: 2, informational: 2 });
    await until(() => inj.wakes.length === 2);
    expect(wakeText(inj.wakes[1]!)).toBe('Universal Market: 4 items need you. Call check_notifications.');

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
    expect(wakeText(queue[0]!)).toBe('Universal Market: 3 items need you. Call check_notifications.');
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
    expect(wakeText(delivered[0]!)).toBe('Universal Market: 4 items need you. Call check_notifications.');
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
    expect(wakeText(queue[0]!)).toBe('Universal Market: 1 item needs you. Call check_notifications.');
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
    expect(wakeText(kept[0]!)).toBe('Universal Market: 3 items need you. Call check_notifications.');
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
    expect(wakeText(inj.wakes[0]!)).toContain('Universal Market: 2 items need you. Call check_notifications.');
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
    expect(readFileSync(outFile, 'utf8')).toBe('Universal Market: 1 item needs you. Call check_notifications.');
    ac.abort();
    await done;
  });
});
