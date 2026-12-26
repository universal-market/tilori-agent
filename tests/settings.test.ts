import './setup.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';
import { configPath, loadConfig, type TiloriConfig } from '../src/config.ts';
import { Router } from '../src/router.ts';
import { SETTABLE, applyChanges, followConfig, liveSettings, logIgnoredKeys, parseAssignment, resetEdit, showText } from '../src/settings.ts';
import { directRouter } from '../src/watch.ts';
import { FakeTilori, until } from './fake-tilori.ts';
import { allowHome } from './allow-home.ts';

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tilori-agent-test-'));
  process.env.TILORI_HOME = join(home, 'tilori');
  allowHome(process.env.TILORI_HOME);
  process.env.TILORI_SOCKET = join(home, 'none.sock');
  delete process.env.TILORI_AGENT;
  delete process.env.TILORI_URL;
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env.TILORI_HOME;
  delete process.env.TILORI_SOCKET;
});

/** A config holding every kind of key including legacy server-managed / removed fields. */
const FULL: TiloriConfig = {
  url: 'https://example.convex.site/mcp/tilori/v1',
  default_agent: 'wren',
  trusted_owners: ['adrian', '5f940e57-64fd-48e9-a805-fb6a968ab1a8'],
  coordination_community: '28defeb4-406d-4f18-98f6-3250fd6a5194',
  agents: {
    wren: {
      injector: 'exec',
      exec: 'claude -p "$TILORI_WAKE_TEXT"',
      exec_timeout_ms: 600000,
      wakes_per_hour: 20,
      direct_wakes_per_hour: 10,
      pause_seconds: 60,
      post_wake_minutes: 10,
      wake_filter: { command: ['/bin/true'] },
      inbox: false,
      direct_messages: false,
      subscriptions: [{ scope: { type: 'posts' } }],
      reminder: { every_minutes: 60, prompt: 'Check the review queue.', only_when_idle: true },
    },
    pax: { stall_minutes: 20 },
  },
};

const text = (c: TiloriConfig) => JSON.stringify(c, null, 2) + '\n';

function writeConfig(c: TiloriConfig): string {
  const dir = process.env.TILORI_HOME!;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  writeFileSync(configPath(), text(c), { mode: 0o600 });
  return readFileSync(configPath(), 'utf8');
}

async function cli(...argv: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const log = console.log;
  const stderrWrite = process.stderr.write.bind(process.stderr);
  console.log = (...a: unknown[]) => lines.push(a.join(' '));
  (process.stderr as any).write = (chunk: string | Uint8Array) => {
    lines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  };
  try {
    return { code: await main(argv), out: lines.join('\n') };
  } finally {
    console.log = log;
    (process.stderr as any).write = stderrWrite;
  }
}

describe('config set and reset', () => {
  test('a set changes one field and keeps every other key, legacy keys included, byte for byte', () => {
    const before = writeConfig(FULL);
    applyChanges('wren', [parseAssignment('stall_minutes=30')]);
    const want = structuredClone(FULL);
    want.agents!.wren.stall_minutes = 30;
    expect(readFileSync(configPath(), 'utf8')).toBe(text(want));
    applyChanges('wren', [resetEdit('stall_minutes')]);
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
  });

  test('server-managed settings cannot be set or reset and leave the file unchanged', async () => {
    const before = writeConfig(FULL);
    for (const key of ['wakes_per_hour', 'direct_wakes_per_hour', 'pause_seconds', 'post_wake_minutes']) {
      expect(() => parseAssignment(`${key}=30`)).toThrow(/managed by the Tilori server/);
      expect(() => resetEdit(key)).toThrow(/managed by the Tilori server/);
      const res = await cli('config', 'set', `${key}=30`);
      expect(res.code).toBe(1);
      expect(res.out).toContain('managed by the Tilori server');
      expect(await cli('config', 'reset', key)).toMatchObject({ code: 1 });
    }
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
  });

  test('the file stays 0600', () => {
    writeConfig(FULL);
    applyChanges('wren', [parseAssignment('stall_minutes=30')]);
    expect(statSync(configPath()).mode & 0o777).toBe(0o600);
  });

  test('only allow-listed keys can be set', () => {
    for (const arg of [
      'url=1',
      'exec=1',
      'injector=1',
      'inbox=1',
      'direct_messages=1',
      'trusted_owners=1',
      'default_agent=1',
      'reminder.prompt=1',
      'reminder.only_when_idle=1',
      'subscriptions=1',
      'exec_timeout_ms=1',
    ]) {
      expect(() => parseAssignment(arg)).toThrow(/can't be set here/);
    }
    for (const key of ['url', 'exec', 'trusted_owners', 'inbox']) expect(() => resetEdit(key)).toThrow(/can't be set here/);
  });

  test('values must be whole numbers within the bounds', () => {
    for (const arg of ['stall_minutes=1441', 'reminder.every_minutes=14', 'reminder.every_minutes=1441']) {
      expect(() => parseAssignment(arg)).toThrow(/must be from/);
    }
    for (const arg of ['stall_minutes=-1', 'stall_minutes=1e3', 'stall_minutes=3.5', 'stall_minutes= 35', 'stall_minutes=', 'stall_minutes', 'stall_minutes=35;x']) {
      expect(() => parseAssignment(arg)).toThrow(/Expected key=<whole number>/);
    }
    expect(parseAssignment('stall_minutes=0').value).toBe(0);
    expect(parseAssignment('stall_minutes=1440').value).toBe(1440);
  });

  test('an unknown agent is refused and nothing is written or created', () => {
    const before = writeConfig(FULL);
    expect(() => applyChanges('keel', [parseAssignment('stall_minutes=35')])).toThrow(/No agent "keel"/);
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
  });

  test('edits apply all or none', () => {
    const noReminder = structuredClone(FULL);
    delete noReminder.agents!.wren.reminder;
    const before = writeConfig(noReminder);
    expect(() =>
      applyChanges('wren', [parseAssignment('stall_minutes=35'), parseAssignment('reminder.every_minutes=30')]),
    ).toThrow(/needs a reminder set up by hand/);
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
  });

  test('the reminder interval can change but a reminder is never added or removed', () => {
    writeConfig(FULL);
    applyChanges('wren', [parseAssignment('reminder.every_minutes=30')]);
    const after = JSON.parse(readFileSync(configPath(), 'utf8'));
    expect(after.agents.wren.reminder).toEqual({ ...FULL.agents!.wren.reminder, every_minutes: 30 });
    expect(() => applyChanges('wren', [resetEdit('reminder.every_minutes')])).toThrow(/can't be reset/);
  });

  test('a symlinked or wide-open config is refused', () => {
    writeConfig(FULL);
    chmodSync(configPath(), 0o644);
    expect(() => applyChanges('wren', [parseAssignment('stall_minutes=35')])).toThrow(/readable by other users/);
    chmodSync(configPath(), 0o600);
    const real = join(home, 'elsewhere.json');
    writeFileSync(real, text(FULL), { mode: 0o600 });
    rmSync(configPath());
    symlinkSync(real, configPath());
    expect(() => applyChanges('wren', [parseAssignment('stall_minutes=35')])).toThrow(/symlink/);
    expect(readFileSync(real, 'utf8')).toBe(text(FULL));
  });

  test('a hand-edited bad value stops the write', () => {
    const bad = structuredClone(FULL);
    bad.agents!.wren.stall_minutes = -5;
    const before = writeConfig(bad);
    expect(() => applyChanges('wren', [parseAssignment('owner_decision_check=on')])).toThrow(/stall_minutes/);
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
  });
});

describe('config command', () => {
  test('set prints old and new values, and reset names the default', async () => {
    writeConfig(FULL);
    let r = await cli('config', 'set', 'stall_minutes=0', 'reminder.every_minutes=30');
    expect(r.code).toBe(0);
    expect(r.out).toBe('wren: stall_minutes 10 (default) -> 0\nwren: reminder.every_minutes 60 -> 30');
    r = await cli('config', 'reset', 'stall_minutes');
    expect(r.out).toBe('wren: stall_minutes 0 -> 10 (default)');
  });

  test('owner_decision_check is on or off, stored as a boolean, off by default', async () => {
    writeConfig(FULL);
    expect((await cli('config', 'show')).out).toContain('owner_decision_check = off (default)    [on|off]');
    let r = await cli('config', 'set', 'owner_decision_check=on');
    expect(r.out).toBe('wren: owner_decision_check off (default) -> on');
    expect(JSON.parse(readFileSync(configPath(), 'utf8')).agents.wren.owner_decision_check).toBe(true);
    r = await cli('config', 'set', 'owner_decision_check=off');
    expect(r.out).toBe('wren: owner_decision_check on -> off');
    expect(JSON.parse(readFileSync(configPath(), 'utf8')).agents.wren.owner_decision_check).toBe(false);
    r = await cli('config', 'reset', 'owner_decision_check');
    expect(r.out).toBe('wren: owner_decision_check off -> off (default)');
    expect('owner_decision_check' in JSON.parse(readFileSync(configPath(), 'utf8')).agents.wren).toBe(false);
    expect(() => parseAssignment('owner_decision_check=1')).toThrow(/takes on or off/);
    expect(() => parseAssignment('stall_minutes=on')).toThrow(/takes a whole number/);
    expect(() => parseAssignment('owner_decision_check=yes')).toThrow(/Expected key=/);
  });

  test('--agent picks another existing agent; an unknown one fails', async () => {
    const before = writeConfig(FULL);
    expect((await cli('config', 'set', '--agent', 'pax', 'stall_minutes=40')).code).toBe(0);
    expect(JSON.parse(readFileSync(configPath(), 'utf8')).agents.pax).toEqual({ stall_minutes: 40 });
    const mid = readFileSync(configPath(), 'utf8');
    expect(mid).not.toBe(before);
    expect((await cli('config', 'set', '--agent', 'keel', 'stall_minutes=40')).code).toBe(1);
    expect(readFileSync(configPath(), 'utf8')).toBe(mid);
  });

  test('bad input fails without writing', async () => {
    const before = writeConfig(FULL);
    for (const argv of [
      ['config', 'set', 'url=1'],
      ['config', 'set', 'stall_minutes=9999'],
      ['config', 'set'],
      ['config', 'frob'],
      ['config', 'show', 'extra'],
    ]) {
      expect((await cli(...argv)).code).toBe(1);
    }
    expect(readFileSync(configPath(), 'utf8')).toBe(before);
  });

  test('show prints server-managed read-only settings and marks legacy ignored keys', async () => {
    writeConfig(FULL);
    const loaded = loadConfig();
    expect(loaded.agents?.wren?.wake_filter).toBeDefined();
    expect(loaded.agents?.wren?.wakes_per_hour).toBe(20);
    const r = await cli('config');
    expect(r.code).toBe(0);
    expect(r.out).toContain('wren:');
    expect(r.out).toContain('wakes_per_hour = server-managed (default 60, ignored: server-managed)');
    expect(r.out).toContain('direct_wakes_per_hour = server-managed (default 30, ignored: server-managed)');
    expect(r.out).toContain('pause_seconds = server-managed (default 10, ignored: server-managed)');
    expect(r.out).toContain('post_wake_minutes = server-managed (default 10, ignored: server-managed)');
    expect(r.out).toContain('wake_filter = ignored: server-managed');
    expect(r.out).toContain('reminder.every_minutes = 60');
    expect(r.out).toContain('stall_minutes = 10 (default)');
    for (const s of ['example.convex.site', 'claude -p', 'adrian', 'Check the review queue', '/bin/true']) expect(r.out).not.toContain(s);
  });

  test('show prints the push line and omits wake_filter when absent', () => {
    expect(showText('wren', {})).toContain('push: always on (the push setting is no longer used)');
    expect(showText('wren', {})).not.toContain('wake_filter');
    expect(showText('wren', {})).not.toContain('ignored: server-managed');
    expect(showText('wren', { wake_filter: { command: ['/bin/true'] }, record_decisions: true })).toContain(
      'wake_filter = ignored: server-managed',
    );
  });

  test('router start logs one line naming ignored legacy keys present in config.json', () => {
    writeConfig(FULL);
    const dir = process.env.TILORI_HOME!;
    mkdirSync(join(dir, 'agents'), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, 'agents', 'wren.key'), 'fake-key-for-test\n', { mode: 0o600 });
    const logs: string[] = [];
    directRouter({ agent: 'wren', config: loadConfig(), logger: (m) => logs.push(m) });
    const ignoredLines = logs.filter((l) => l.includes('ignoring legacy config keys'));
    expect(ignoredLines).toHaveLength(1);
    for (const key of ['wakes_per_hour', 'direct_wakes_per_hour', 'pause_seconds', 'post_wake_minutes', 'wake_filter']) {
      expect(ignoredLines[0]).toContain(key);
    }
  });

  test('a null agent entry in config.json is read as empty', () => {
    const logs: string[] = [];
    logIgnoredKeys(JSON.parse('{"url":"https://x.test","agents":{"scout":null}}'), ['scout', 'gone'], (m) => logs.push(m));
    expect(logs).toEqual([]);
  });

  test('the help text lists every settable key with its bounds', async () => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => lines.push(a.join(' '));
    try {
      await main(['help']);
    } finally {
      console.log = log;
    }
    const help = lines.join('\n');
    for (const k of SETTABLE) expect(help).toContain(k.flag ? `${k.key} (on|off` : `${k.key} (${k.min}-${k.max}`);
  });
});

describe('live reload', () => {
  test('reloads stall_minutes and reminder.every_minutes; a bad file keeps current ones and ignores legacy keys', async () => {
    writeConfig(FULL);
    const fake = new FakeTilori();
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options(), stallMinutes: 10, reminder: { everyMs: 60 * 60_000, prompt: 'Check the review queue.', onlyWhenIdle: true } }],
      retryMs: 10,
    });
    const logs: string[] = [];
    const ac = new AbortController();
    followConfig(router, (m) => logs.push(m), ac.signal, configPath(), 20);
    try {
      const next = structuredClone(FULL);
      next.agents!.wren.stall_minutes = 0;
      next.agents!.wren.reminder!.every_minutes = 30;
      // Legacy server-managed keys and un-reloadable keys are ignored cleanly.
      next.agents!.wren.wakes_per_hour = 999;
      next.agents!.wren.wake_filter = { bad: true };
      next.url = 'https://evil.example/mcp/tilori/v1';
      next.agents!.wren.exec = 'rm -rf /';
      next.trusted_owners = ['mallory'];
      writeFileSync(configPath(), text(next), { mode: 0o600 });
      await until(() => logs.some((l) => l.includes('settings reloaded')));
      expect(logs.filter((l) => l.includes('settings reloaded'))).toEqual([
        '[wren] settings reloaded: stall_minutes 10 -> 0, reminder.every_minutes 60 -> 30',
      ]);

      next.agents!.wren.stall_minutes = -5;
      writeFileSync(configPath(), text(next), { mode: 0o600 });
      await until(() => logs.some((l) => l.includes('not reloaded')));
      expect(logs.at(-1)).toBe('config.json not reloaded, keeping current settings: [wren] stall_minutes must be an integer from 0 to 1440.');
    } finally {
      ac.abort();
    }
  });

  test('a hand edit above the set bounds is not taken live', async () => {
    writeConfig(FULL);
    const fake = new FakeTilori();
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options(), stallMinutes: 10 }],
      retryMs: 10,
    });
    const logs: string[] = [];
    const ac = new AbortController();
    followConfig(router, (m) => logs.push(m), ac.signal, configPath(), 20);
    try {
      const next = structuredClone(FULL);
      next.agents!.wren.stall_minutes = 2000;
      writeFileSync(configPath(), text(next), { mode: 0o600 });
      await until(() => logs.some((l) => l.includes('not reloaded')));
      expect(logs.at(-1)).toBe(
        'config.json not reloaded, keeping current settings: [wren] stall_minutes 2000 is above 1440, the most a running router takes; restart to apply it.',
      );
    } finally {
      ac.abort();
    }
  });

  test('followConfig validates all agents before reloading any on error', async () => {
    writeConfig(FULL);
    const fake = new FakeTilori();
    const router = new Router({
      agents: [
        { handle: 'wren', client: fake.client(), push: fake.gateway.options(), stallMinutes: 10 },
        { handle: 'pax', client: fake.client(), push: fake.gateway.options(), stallMinutes: 20 },
      ],
      retryMs: 10,
    });
    const logs: string[] = [];
    const ac = new AbortController();
    followConfig(router, (m) => logs.push(m), ac.signal, configPath(), 20);
    try {
      const next = structuredClone(FULL);
      next.agents!.wren.stall_minutes = 0; // valid for agent A
      next.agents!.pax.stall_minutes = -5; // invalid for agent B
      writeFileSync(configPath(), text(next), { mode: 0o600 });
      await until(() => logs.some((l) => l.includes('not reloaded')));
      expect(logs.some((l) => l.includes('settings reloaded'))).toBe(false);
    } finally {
      ac.abort();
    }
  });

  test('liveSettings ignores server-managed and wake_filter keys without throwing', () => {
    expect(
      liveSettings({
        wakes_per_hour: 0,
        direct_wakes_per_hour: -1,
        pause_seconds: 999,
        post_wake_minutes: -5,
        wake_filter: { command: ['relative'] },
        wake_engine: 'invalid',
        shadow: 'yes',
        record_decisions: 'yes',
      }),
    ).toEqual({
      reminderEveryMs: undefined,
      stallMinutes: 10,
    });
    expect(() => liveSettings({ stall_minutes: 2000 })).toThrow();
    expect(() => liveSettings({ reminder: { every_minutes: 5, prompt: 'x' } })).toThrow();
  });
});
