import './setup.ts';
import { existsSync, lstatSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { removeTempDirs, tempDir } from './temp.ts';
import { activityDir, ago, promptSignal, readLastEventSignal, signalFile, stallMinutes, statusLine, touchSignal, watchSignal, writeLastEventSignal } from '../src/activity.ts';
import { Router } from '../src/router.ts';
import type { DeliverResult, Injector, Wake } from '../src/types.ts';
import { FakeTilori, until } from './fake-tilori.ts';

let dir = '';
const saved = process.env.TILORI_SOCKET;
afterAll(removeTempDirs);

beforeEach(() => {
  dir = tempDir('tilori-activity-');
  process.env.TILORI_SOCKET = join(dir, 'router.sock');
});
afterEach(() => {
  if (saved === undefined) delete process.env.TILORI_SOCKET;
  else process.env.TILORI_SOCKET = saved;
});

/** Creates or updates a signal file with the given mtime (ms). */
function touch(name: string, ms: number) {
  const p = join(dir, name);
  writeFileSync(p, '');
  utimesSync(p, ms / 1000, ms / 1000);
}

describe('prompt signal', () => {
  test('the run directory is the socket\'s', () => {
    expect(activityDir()).toBe(dir);
  });

  test('no files: never flagged, and status says the client can\'t report prompts', () => {
    const s = promptSignal('wren');
    expect(s).toEqual({ blockedSince: null, reports: false, tracked: true });
  });

  test('no run dir (no router): status says prompts are not tracked', () => {
    process.env.TILORI_SOCKET = join(dir, 'missing', 'router.sock');
    const s = promptSignal('wren');
    expect(s).toEqual({ blockedSince: null, reports: false, tracked: false });
  });

  test('activity only: ok', () => {
    touch('activity-wren', Date.now());
    expect(promptSignal('wren')).toEqual({ blockedSince: null, reports: true, tracked: true });
  });

  test('blocked newer than activity: blocked; the next tool call clears it', () => {
    const t = Date.UTC(2026, 9, 29, 2, 5);
    touch('activity-wren', t - 60_000);
    touch('blocked-wren', t);
    expect(promptSignal('wren').blockedSince).toBe(t);
    expect(statusLine('wren', promptSignal('wren'), watchSignal('wren'), { now: t })).toBe(
      'wren: blocked on a prompt since 02:05 UTC',
    );
    touch('activity-wren', t + 1000);
    expect(promptSignal('wren')).toEqual({ blockedSince: null, reports: true, tracked: true });
  });

  test('a denied prompt fires no tool call, so it stays blocked until the next one', () => {
    const t = Date.now() - 30 * 60_000;
    touch('blocked-wren', t);
    expect(promptSignal('wren').blockedSince).toBe(t);
  });

  test('another agent\'s files, symlinks and invalid handles are ignored', () => {
    touch('blocked-pax', Date.now());
    expect(promptSignal('wren').blockedSince).toBeNull();
    const target = join(dir, 'elsewhere');
    writeFileSync(target, '');
    symlinkSync(target, join(dir, 'blocked-wren'));
    expect(promptSignal('wren')).toEqual({ blockedSince: null, reports: false, tracked: true });
    touch('blocked-..', Date.now());
    expect(promptSignal('..').blockedSince).toBeNull();
    expect(promptSignal('../wren').blockedSince).toBeNull();
  });

  test('stall_minutes: default 10, 0 turns it off, bad values throw', () => {
    expect(stallMinutes(undefined)).toBe(10);
    expect(stallMinutes(0)).toBe(0);
    expect(stallMinutes(1440)).toBe(1440);
    for (const bad of [-1, 1.5, '10', 1441, null]) expect(() => stallMinutes(bad)).toThrow();
  });
});

describe('status line', () => {
  const now = Date.UTC(2026, 9, 30, 1, 0);
  const line = (opts: { stallMinutes?: number } = {}, router = false) =>
    statusLine('wren', promptSignal('wren'), watchSignal('wren', dir, router), { now, ...opts });
  const START =
    'nothing is pushed to this agent. Start its monitor (in Claude Code, restart the session) or router, or check Tilori yourself with check_notifications.';

  test('nothing has ever polled: never watched, with what to do', () => {
    expect(line()).toBe(`wren: never watched on this machine: ${START}`);
  });

  test('polling started but nothing answered yet: says so, not "start it"', () => {
    touch('attempting-wren', now - 5_000);
    expect(line()).toContain('never watched on this machine: a monitor or router is polling, but no poll has succeeded yet');
  });

  test('watched, no wakes yet; who polls at the end', () => {
    touch('watching-wren', now - 20_000);
    expect(line()).toBe('wren: watched; no wakes yet; polled directly');
    expect(line({}, true)).toBe('wren: watched; no wakes yet; polled by the router');
  });

  test('acted since the last wake', () => {
    touch('watching-wren', now - 10_000);
    touch('woke-wren', now - 12 * 60_000);
    touch('activity-wren', now - 11 * 60_000);
    expect(line()).toBe('wren: watched; last wake 12 min ago (00:48 UTC), acted since; polled directly');
  });

  test('no action: "yet" below stall_minutes, then how long', () => {
    touch('watching-wren', now - 10_000);
    touch('activity-wren', now - 30 * 60_000);
    touch('woke-wren', now - 60_000);
    expect(line()).toBe('wren: watched; last wake 1 min ago (00:59 UTC), no action yet; polled directly');
    touch('woke-wren', now - 12 * 60_000);
    expect(line()).toBe('wren: watched; last wake 12 min ago (00:48 UTC), no action for 12 min; polled directly');
    expect(line({ stallMinutes: 30 })).toBe('wren: watched; last wake 12 min ago (00:48 UTC), no action yet; polled directly');
  });

  test('a client without the hooks: no claim about actions', () => {
    touch('watching-wren', now - 10_000);
    touch('woke-wren', now - 12 * 60_000);
    expect(line()).toBe('wren: watched; last wake 12 min ago (00:48 UTC); polled directly');
  });

  test('stopped polling: not watched for, with what to do', () => {
    touch('watching-wren', now - 40 * 60_000);
    expect(line()).toBe(`wren: not watched for 40 min (since 00:20 UTC): ${START}`);
  });

  test('still polling but failing: points at the key and network, not a restart', () => {
    touch('watching-wren', now - 40 * 60_000);
    touch('attempting-wren', now - 20_000);
    expect(line()).toBe(
      "wren: not watched for 40 min (since 00:20 UTC): a monitor or router is running, but its polls are failing; check the agent's key and network (the tilori-agent log says which).",
    );
  });

  test('a refused key: says stopped and to re-run init, until a poll succeeds again (UNI-761)', () => {
    const STOPPED =
      "wren: stopped: Tilori refused the agent's key (HTTP 401). Re-run tilori-agent init --agent wren with the agent's key; the watcher picks it up within a minute.";
    touch('attempting-wren', now - 20_000);
    touch('rejected-wren', now - 20_000);
    expect(line()).toBe(STOPPED);
    touch('watching-wren', now - 40 * 60_000);
    expect(line()).toBe(STOPPED);
    // A good poll after the refusal: watched again.
    touch('watching-wren', now - 5_000);
    expect(line()).toStartWith('wren: watched;');
    // An old refusal with nothing retrying: the usual "not watched" line.
    touch('watching-wren', now - 40 * 60_000);
    touch('rejected-wren', now - 30 * 60_000);
    expect(line()).toStartWith('wren: not watched for 40 min');
  });

  test('blocked on a prompt still comes first', () => {
    touch('watching-wren', now - 10_000);
    touch('activity-wren', now - 120_000);
    touch('blocked-wren', now - 60_000);
    expect(line()).toBe('wren: blocked on a prompt since 00:59 UTC');
  });

  test('long gaps in hours, and the date when it isn\'t today', () => {
    touch('watching-wren', now - 10_000);
    touch('activity-wren', now - 10 * 3600_000);
    touch('woke-wren', now - 9 * 3600_000);
    expect(line()).toBe('wren: watched; last wake 9 h ago (2026-10-29 16:00 UTC), no action for 9 h; polled directly');
    touch('watching-wren', now - 25 * 3600_000);
    expect(line()).toBe(`wren: not watched for 25 h (since 2026-10-29 00:00 UTC): ${START}`);
  });

  test('ago: minutes, hours, and the date when it isn\'t today', () => {
    expect(ago(now - 20_000, now)).toBe('just now (00:59 UTC)');
    expect(ago(now - 3 * 3600_000, now)).toBe('3 h ago (2026-10-29 22:00 UTC)');
  });

  test('symlinked or invalid signal files are ignored', () => {
    const target = join(dir, 'elsewhere');
    writeFileSync(target, '');
    symlinkSync(target, join(dir, 'watching-wren'));
    expect(watchSignal('wren', dir).watching).toBeNull();
    expect(watchSignal('../wren', dir).watching).toBeNull();
  });

  test('touchSignal creates a 0600 file, refuses a symlink and an invalid handle', () => {
    touchSignal(dir, 'woke', 'wren');
    expect(lstatSync(join(dir, 'woke-wren')).mode & 0o777).toBe(0o600);
    const target = join(dir, 'target');
    writeFileSync(target, '');
    utimesSync(target, 1, 1);
    symlinkSync(target, join(dir, 'watching-wren'));
    expect(() => touchSignal(dir, 'watching', 'wren')).toThrow();
    expect(lstatSync(target).mtimeMs).toBe(1000);
    expect(() => touchSignal(dir, 'woke', '../x')).toThrow();
  });

  test('signalFile separates product with a dot so "x" + tilori never collides with "x-tilori" combined', () => {
    for (const kind of ['watching', 'woke', 'push', 'caps', 'last-event']) {
      expect(signalFile(kind, 'x', 'tilori')).toBe(`${kind}-x.tilori`);
      expect(signalFile(kind, 'x-tilori')).toBe(`${kind}-x-tilori`);
      expect(signalFile(kind, 'x', 'tilori')).not.toBe(signalFile(kind, 'x-tilori'));
    }
    touchSignal(dir, 'watching', 'x', 'tilori');
    writeLastEventSignal(dir, 'x', { id: 'wake:1:1:1:0:0', key: '1:1:1:0:0' }, 'tilori');
    expect(watchSignal('x', dir, false, 'tilori').watching).not.toBeNull();
    expect(watchSignal('x-tilori', dir).watching).toBeNull();
    expect(readLastEventSignal('x', dir, 'tilori')?.id).toBe('wake:1:1:1:0:0');
    expect(readLastEventSignal('x-tilori', dir)).toBeNull();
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

function routerWith(stall: number) {
  const fake = new FakeTilori();
  const logs: string[] = [];
  const router = new Router({
    agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options(), stallMinutes: stall }],
    logger: (m) => logs.push(m),
    retryMs: 10,
  });
  const inj = new Recorder();
  router.register('wren', inj);
  const ac = new AbortController();
  const done = router.run(ac.signal);
  return { fake, logs, inj, ac, done };
}

describe('router stall line', () => {
  test('logs once after stall_minutes with the wakes accepted since, then clears', async () => {
    const since = Date.now() - 11 * 60_000;
    touch('activity-wren', since - 1000);
    touch('blocked-wren', since);
    const { fake, logs, inj, ac, done } = routerWith(10);
    await until(() => fake.gateway.open === 1);
    for (let i = 1; i <= 3; i++) {
      fake.gateway.emitWake({ seq: i, action_required: 1, new: 1, informational: 0 });
      await until(() => inj.wakes.length === i);
    }
    const blocked = logs.filter((l) => l.includes('blocked on a prompt'));
    expect(blocked).toEqual([`[wren] blocked on a prompt since ${new Date(since).toISOString().slice(11, 16)} UTC, 1 wake pending`]);
    touch('activity-wren', Date.now());
    fake.gateway.emitWake({ seq: 4, action_required: 1, new: 1, informational: 0 });
    await until(() => inj.wakes.length === 4);
    expect(logs.filter((l) => l.includes('no longer blocked'))).toEqual(['[wren] no longer blocked on a prompt']);
    // Only the handle, a time and a count: no ids or text.
    for (const l of logs.filter((l) => l.includes('prompt'))) expect(l).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
    ac.abort();
    await done;
  });

  test('not before stall_minutes, and never with stall_minutes 0', async () => {
    touch('blocked-wren', Date.now() - 5 * 60_000);
    for (const stall of [10, 0]) {
      const { fake, logs, inj, ac, done } = routerWith(stall);
      await until(() => fake.gateway.open === 1);
      fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
      await until(() => inj.wakes.length === 1);
      if (stall === 0) touch('blocked-wren', Date.now() - 60 * 60_000);
      fake.gateway.emitWake({ seq: 2, action_required: 1, new: 1, informational: 0 });
      await until(() => inj.wakes.length === 2);
      expect(logs.filter((l) => l.includes('prompt'))).toEqual([]);
      ac.abort();
      await done;
    }
  });
});

describe('router status files', () => {
  function run(signalDir?: string) {
    const fake = new FakeTilori();
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options() }],
      retryMs: 10,
      signalDir,
    });
    const inj = new Recorder();
    router.register('wren', inj);
    const ac = new AbortController();
    const done = router.run(ac.signal);
    return { fake, inj, ac, done };
  }

  test('stream open touches watching-; an accepted wake touches woke-', async () => {
    const { fake, inj, ac, done } = run(dir);
    await until(() => watchSignal('wren', dir).watching !== null);
    expect(watchSignal('wren', dir).woke).toBeNull();
    fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
    await until(() => inj.wakes.length === 1);
    await until(() => watchSignal('wren', dir).woke !== null);
    ac.abort();
    await done;
  });

  test('without signalDir nothing is written', async () => {
    const { fake, inj, ac, done } = run(undefined);
    await until(() => fake.gateway.open === 1);
    fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
    await until(() => inj.wakes.length === 1);
    expect(watchSignal('wren', dir)).toMatchObject({ attempting: null, watching: null, woke: null });
    ac.abort();
    await done;
  });
});
