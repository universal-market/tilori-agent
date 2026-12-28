import './setup.ts';
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { saveConfig, type TiloriConfig } from '../src/config.ts';
import { main } from '../src/cli.ts';
import {
  CLAUDE_PLUGINS,
  MARKET_PLUGIN_ID,
  PLUGIN_ID,
  TILORI_PLUGIN_ID,
  claudeBinary,
  claudePluginIO,
  configurePluginWithClaude,
  pluginsFor,
  readPluginConfigFromClaude,
  syncCommandFor,
} from '../src/hosts/claude/plugin-io.ts';
import {
  setPluginIO,
  SYNC_LINES,
  syncPlugin,
  syncPluginAfterSave,
  wantedValues,
  type PluginConfig,
  type PluginValues,
} from '../src/plugin-sync.ts';
import { allowHome } from './allow-home.ts';
import { removeTempDirs, tempDir } from './temp.ts';

// UNI-882 (design fb13dbe9; Bastion e7060719, Juniper 794a2c07): tilori-agent
// is the only writer of the plugin's tilori_url and market_url options.

const TILORI = 'https://ws.example.test/mcp/tilori/v1';
const MARKET = 'https://ws-market.example.test/mcp/v1';
const PROD_T = 'https://tilori.ai/mcp/tilori/v1';
const PROD_M = 'https://prod-market.example.test/mcp/v1';
const KEY = 'tlr_secret_key_never_shown';
const cfg = (extra: Partial<TiloriConfig> = {}): TiloriConfig => ({ url: TILORI, market_url: MARKET, default_agent: 'wren', ...extra });

/** A fake Claude Code: only universal-market installed, and every configure call. */
function fake(current: PluginConfig | null, fail = false) {
  const calls: PluginValues[] = [];
  setPluginIO({
    read: async (id) => (id === undefined || id === PLUGIN_ID ? current : null),
    configure: async (v) => {
      calls.push(v);
      return fail ? 'failed' : null;
    },
  });
  return calls;
}

/** A fake Claude Code with per-plugin state: null means not installed. */
function fakePlugins(installed: Partial<Record<string, PluginConfig | null>>, failIds: string[] = []) {
  const reads: string[] = [];
  const calls: Array<{ pluginId: string | undefined; values: PluginValues }> = [];
  setPluginIO({
    plugins: CLAUDE_PLUGINS,
    read: async (id = PLUGIN_ID) => {
      reads.push(id);
      return installed[id] ?? null;
    },
    configure: async (values, id) => {
      calls.push({ pluginId: id, values });
      return id && failIds.includes(id) ? 'failed' : null;
    },
  });
  return { reads, calls };
}
const prodDefaults = { tilori_default: PROD_T, market_default: PROD_M };

afterAll(removeTempDirs);

afterEach(() => {
  setPluginIO({ read: async () => null, configure: async () => 'not in tests' });
  delete process.env.TILORI_HOME;
  delete process.env.TILORI_PLUGIN;
});

describe('wantedValues: config.json only', () => {
  test('both URLs, normalised', () => {
    expect(wantedValues(cfg())).toEqual({ tilori_url: TILORI, market_url: MARKET });
    expect(wantedValues(cfg({ url: 'https://ws.example.test', market_url: 'https://ws-market.example.test' }))).toEqual({ tilori_url: TILORI, market_url: MARKET });
  });
  test('no market_url: only tilori_url', () => {
    expect(wantedValues(cfg({ market_url: undefined }))).toEqual({ tilori_url: TILORI });
  });
  test('the header helper refuses these shapes, so they are never written (Bastion e7060719 1)', () => {
    for (const bad of [
      { url: `${TILORI}?x=1` },
      { url: `${TILORI}#frag` },
      { url: 'https://user:pw@ws.example.test/mcp/tilori/v1' },
      { url: 'https://ws.example.test/mcp/\ttilori/v1' },
      { url: 'https://ws.example.test/mcp/tilori/v1\n' + 'x' },
      { market_url: `${MARKET}#x` },
      { url: 'http://ws.example.test/mcp/tilori/v1' },
    ])
      expect(() => wantedValues(cfg(bad))).toThrow();
    expect(() => wantedValues({})).toThrow('No "url" in config.json');
  });
});

describe('syncPlugin', () => {
  test('options already match (a Connect-panel user): nothing written, says so', async () => {
    const calls = fake({ tilori_url: TILORI, market_url: `${MARKET}/`, ...prodDefaults });
    const r = await syncPlugin(cfg());
    expect(r).toEqual({ code: 0, lines: [SYNC_LINES.same], changed: false });
    expect(calls).toEqual([]);
  });

  test('a drifted market_url: only that option is written, and the output says what changed and to restart', async () => {
    const calls = fake({ tilori_url: TILORI, ...prodDefaults });
    const r = await syncPlugin(cfg());
    expect(calls).toEqual([{ market_url: MARKET }]);
    expect(r.code).toBe(0);
    expect(r.changed).toBe(true);
    expect(r.lines).toEqual(['tilori_url unchanged', `market_url: ${PROD_M} → ${MARKET}`, SYNC_LINES.restart]);
  });

  test('both at the production defaults: both written', async () => {
    const calls = fake({ ...prodDefaults });
    const r = await syncPlugin(cfg());
    expect(calls).toEqual([{ tilori_url: TILORI, market_url: MARKET }]);
    expect(r.lines).toEqual([`tilori_url: ${PROD_T} → ${TILORI}`, `market_url: ${PROD_M} → ${MARKET}`, SYNC_LINES.restart]);
  });

  test("an old option's query, fragment or credentials are never shown", async () => {
    fake({ tilori_url: TILORI, market_url: 'https://u:p@old.example.test/mcp/v1?token=secretish#f', ...prodDefaults });
    const r = await syncPlugin(cfg());
    const all = r.lines.join('\n');
    expect(all).toContain(`market_url: https://old.example.test/mcp/v1 → ${MARKET}`);
    for (const s of ['secretish', 'u:p', '#f']) expect(all).not.toContain(s);
  });

  test('an option equal but for a query still counts as drift', async () => {
    const calls = fake({ tilori_url: `${TILORI}?agent=x`, market_url: MARKET, ...prodDefaults });
    await syncPlugin(cfg());
    expect(calls).toEqual([{ tilori_url: TILORI }]);
  });

  test('no market_url in config.json: the market option is left alone and the output says so', async () => {
    const calls = fake({ ...prodDefaults });
    const r = await syncPlugin(cfg({ market_url: undefined }));
    expect(calls).toEqual([{ tilori_url: TILORI }]);
    expect(r.lines).toContain(SYNC_LINES.noMarket);
  });

  test("Claude Code or the plugin can't be read: exit 1 with one line, nothing written", async () => {
    const calls = fake(null);
    expect(await syncPlugin(cfg())).toEqual({ code: 1, lines: [SYNC_LINES.unread], changed: false });
    expect(calls).toEqual([]);
  });

  test('configure fails: exit 1 and the exact command to run by hand, URLs only', async () => {
    fake({ ...prodDefaults }, true);
    const r = await syncPlugin(cfg());
    expect(r.code).toBe(1);
    expect(r.lines).toEqual([SYNC_LINES.byHand({ tilori_url: TILORI, market_url: MARKET })]);
    expect(r.lines[0]).toContain(`echo '{"tilori_url":"${TILORI}","market_url":"${MARKET}"}' | claude plugin configure universal-market@tilori-claude --values-stdin`);
  });

  test('only the two URLs ever reach configure, never the key or a path (Bastion e7060719 3)', async () => {
    const calls = fake({ ...prodDefaults });
    const r = await syncPlugin({ ...cfg(), agents: { wren: {} } });
    for (const c of calls) expect(Object.keys(c).sort()).toEqual(['market_url', 'tilori_url']);
    expect(JSON.stringify([calls, r.lines])).not.toContain(KEY);
    expect(JSON.stringify(calls)).not.toContain('.key');
  });

  test('another home: refused, with that home\'s launcher command; the plugin is not read', async () => {
    const h = tempDir('sync-other-');
    chmodSync(h, 0o700);
    allowHome(h);
    process.env.TILORI_HOME = h;
    let read = false;
    setPluginIO({ read: async () => ((read = true), null), configure: async () => null });
    const r = await syncPlugin(cfg());
    expect(r.code).toBe(2);
    expect(r.lines[0]).toContain(`tilori-agent claude --home ${h}`);
    expect(read).toBe(false);
  });
});

describe('syncPlugin across split plugins (universal-market, tilori, market)', () => {
  test('only universal-market installed: same calls and output as today', async () => {
    const { reads, calls } = fakePlugins({ [PLUGIN_ID]: { ...prodDefaults } });
    const r = await syncPlugin(cfg());
    expect(reads).toEqual([PLUGIN_ID, TILORI_PLUGIN_ID, MARKET_PLUGIN_ID]);
    expect(calls).toEqual([{ pluginId: PLUGIN_ID, values: { tilori_url: TILORI, market_url: MARKET } }]);
    expect(r).toEqual({
      code: 0,
      lines: [`tilori_url: ${PROD_T} → ${TILORI}`, `market_url: ${PROD_M} → ${MARKET}`, SYNC_LINES.restart],
      changed: true,
    });
  });

  test('only tilori and market installed: tilori gets only tilori_url, market gets only market_url', async () => {
    const { calls } = fakePlugins({
      [TILORI_PLUGIN_ID]: { tilori_default: PROD_T },
      [MARKET_PLUGIN_ID]: { market_default: PROD_M },
    });
    const r = await syncPlugin(cfg());
    expect(calls).toEqual([
      { pluginId: TILORI_PLUGIN_ID, values: { tilori_url: TILORI } },
      { pluginId: MARKET_PLUGIN_ID, values: { market_url: MARKET } },
    ]);
    expect(r.code).toBe(0);
    expect(r.changed).toBe(true);
    expect(r.lines).toEqual([
      `tilori: tilori_url: ${PROD_T} → ${TILORI}`,
      `market: market_url: ${PROD_M} → ${MARKET}`,
      SYNC_LINES.restart,
    ]);
    expect(JSON.stringify(calls.find((c) => c.pluginId === TILORI_PLUGIN_ID)?.values)).not.toContain('market');
    expect(JSON.stringify(calls.find((c) => c.pluginId === MARKET_PLUGIN_ID)?.values)).not.toContain('tilori');
  });

  test('all three installed: each gets only its own keys', async () => {
    const { calls } = fakePlugins({
      [PLUGIN_ID]: { ...prodDefaults },
      [TILORI_PLUGIN_ID]: { tilori_default: PROD_T },
      [MARKET_PLUGIN_ID]: { market_default: PROD_M },
    });
    const r = await syncPlugin(cfg());
    expect(calls).toEqual([
      { pluginId: PLUGIN_ID, values: { tilori_url: TILORI, market_url: MARKET } },
      { pluginId: TILORI_PLUGIN_ID, values: { tilori_url: TILORI } },
      { pluginId: MARKET_PLUGIN_ID, values: { market_url: MARKET } },
    ]);
    expect(r.code).toBe(0);
    expect(r.changed).toBe(true);
    expect(r.lines).toEqual([
      `tilori_url: ${PROD_T} → ${TILORI}`,
      `market_url: ${PROD_M} → ${MARKET}`,
      `tilori: tilori_url: ${PROD_T} → ${TILORI}`,
      `market: market_url: ${PROD_M} → ${MARKET}`,
      SYNC_LINES.restart,
    ]);
  });

  test('none installed: no error in syncPluginAfterSave, and no configure calls', async () => {
    const { reads, calls } = fakePlugins({});
    expect(await syncPluginAfterSave(cfg())).toEqual([]);
    expect(reads).toEqual([PLUGIN_ID, TILORI_PLUGIN_ID, MARKET_PLUGIN_ID]);
    expect(calls).toEqual([]);
  });

  test('no market_url configured: market plugin is skipped silently and tilori gets only tilori_url', async () => {
    const { calls } = fakePlugins({
      [TILORI_PLUGIN_ID]: { tilori_default: PROD_T },
      [MARKET_PLUGIN_ID]: { market_default: PROD_M },
    });
    const r = await syncPlugin(cfg({ market_url: undefined }));
    expect(calls).toEqual([{ pluginId: TILORI_PLUGIN_ID, values: { tilori_url: TILORI } }]);
    expect(r.code).toBe(0);
    expect(r.changed).toBe(true);
    expect(r.lines).toEqual([`tilori: tilori_url: ${PROD_T} → ${TILORI}`, SYNC_LINES.restart]);

    // Only market installed and no market_url in config: skipped with no error.
    const onlyM = fakePlugins({ [MARKET_PLUGIN_ID]: { market_default: PROD_M } });
    const rm = await syncPlugin(cfg({ market_url: undefined }));
    expect(onlyM.calls).toEqual([]);
    expect(rm).toEqual({ code: 0, lines: [SYNC_LINES.noMarket], changed: false });
  });

  test("products.<p>.url values never cross to the other plugin's option", async () => {
    const P_TILORI = 'https://prod-a.example.test/mcp/tilori/v1';
    const P_MARKET = 'https://prod-b.example.test/mcp/v1';
    const { calls } = fakePlugins({
      [TILORI_PLUGIN_ID]: { tilori_default: PROD_T },
      [MARKET_PLUGIN_ID]: { market_default: PROD_M },
    });
    const r = await syncPlugin({
      url: TILORI,
      market_url: MARKET,
      products: {
        tilori: { url: P_TILORI, key: 'separate' },
        market: { url: P_MARKET, key: 'separate' },
      },
    });
    expect(r.code).toBe(0);
    expect(calls).toEqual([
      { pluginId: TILORI_PLUGIN_ID, values: { tilori_url: P_TILORI } },
      { pluginId: MARKET_PLUGIN_ID, values: { market_url: P_MARKET } },
    ]);
    expect(JSON.stringify(calls[0])).not.toContain(P_MARKET);
    expect(JSON.stringify(calls[1])).not.toContain(P_TILORI);
  });

  test('configure failure on split plugin names that plugin in the by-hand command', async () => {
    fakePlugins({ [TILORI_PLUGIN_ID]: { tilori_default: PROD_T } }, [TILORI_PLUGIN_ID]);
    const r = await syncPlugin(cfg());
    expect(r.code).toBe(1);
    expect(r.lines[0]).toContain(`claude plugin configure ${TILORI_PLUGIN_ID} --values-stdin`);
    expect(r.lines[0]).toContain(TILORI);
    expect(r.lines[0]).not.toContain(MARKET);
  });

  test('partial configure failure keeps earlier changes, returns code 1 and changed true, and includes restart line', async () => {
    fakePlugins(
      {
        [TILORI_PLUGIN_ID]: { tilori_default: PROD_T },
        [MARKET_PLUGIN_ID]: { market_default: PROD_M },
      },
      [MARKET_PLUGIN_ID],
    );
    const r = await syncPlugin(cfg());
    expect(r).toEqual({
      code: 1,
      changed: true,
      lines: [
        `tilori: tilori_url: ${PROD_T} → ${TILORI}`,
        SYNC_LINES.byHand({ market_url: MARKET }, MARKET_PLUGIN_ID),
        SYNC_LINES.restart,
      ],
    });
    expect(await syncPluginAfterSave(cfg())).toEqual(r.lines);
  });

  test('TILORI_PLUGIN=tilori scopes syncPlugin and all lines to tilori@tilori-claude only', async () => {
    process.env.TILORI_PLUGIN = 'tilori';
    expect(claudePluginIO.pluginId).toBe(TILORI_PLUGIN_ID);
    expect(claudePluginIO.launcher).toBe('~/.claude/plugins/data/tilori-tilori-claude/tilori-agent');
    expect(syncCommandFor()).toBe('sh ~/.claude/plugins/data/tilori-tilori-claude/tilori-agent sync-plugin');
    expect(claudePluginIO.plugins.map((p) => p.id)).toEqual([TILORI_PLUGIN_ID]);

    const reads: string[] = [];
    const calls: Array<{ pluginId: string | undefined; values: PluginValues }> = [];
    const install = (mode: 'drift' | 'same' | 'none' | 'fail') =>
      setPluginIO({
        // Do not override plugins, so host().pluginIO.plugins (pluginsFor()) is used.
        read: async (id = claudePluginIO.pluginId) => {
          reads.push(id);
          if (mode === 'none') return null;
          if (id === PLUGIN_ID) return { ...prodDefaults };
          if (id === MARKET_PLUGIN_ID) return { market_default: PROD_M };
          if (id === TILORI_PLUGIN_ID) return mode === 'same' ? { tilori_url: TILORI, tilori_default: PROD_T } : { tilori_default: PROD_T };
          return null;
        },
        configure: async (values, id) => {
          calls.push({ pluginId: id, values });
          return mode === 'fail' ? 'failed' : null;
        },
      });

    // Changed (even though universal-market and market are also installed): only tilori is read & written.
    install('drift');
    const changed = await syncPlugin(cfg());
    expect(reads).toEqual([TILORI_PLUGIN_ID]);
    expect(calls).toEqual([{ pluginId: TILORI_PLUGIN_ID, values: { tilori_url: TILORI } }]);
    expect(changed.code).toBe(0);
    expect(changed.changed).toBe(true);
    expect(changed.lines.join('\n')).not.toMatch(/universal[- ]market/i);

    // Same: says Tilori plugin.
    reads.length = 0;
    calls.length = 0;
    install('same');
    const same = await syncPlugin(cfg());
    expect(reads).toEqual([TILORI_PLUGIN_ID]);
    expect(calls).toEqual([]);
    expect(same).toEqual({
      code: 0,
      lines: ['The Tilori plugin already uses the URLs in config.json; nothing to change.'],
      changed: false,
    });
    expect(same.lines.join('\n')).not.toMatch(/universal[- ]market/i);

    // Unread: says Tilori plugin.
    install('none');
    const unread = await syncPlugin(cfg());
    expect(unread.code).toBe(1);
    expect(unread.lines[0]).toContain('Tilori plugin');
    expect(unread.lines[0]).not.toMatch(/universal[- ]market/i);

    // By-hand failure: names tilori@tilori-claude and Tilori plugin.
    install('fail');
    const byHand = await syncPlugin(cfg());
    expect(byHand.code).toBe(1);
    expect(byHand.lines[0]).toContain('Tilori plugin');
    expect(byHand.lines[0]).toContain(`claude plugin configure ${TILORI_PLUGIN_ID} --values-stdin`);
    expect(byHand.lines[0]).not.toMatch(/universal[- ]market/i);

    // otherHome: names tilori-tilori-claude launcher and Tilori plugin.
    const h = tempDir('sync-tilori-other-');
    chmodSync(h, 0o700);
    allowHome(h);
    process.env.TILORI_HOME = h;
    const other = await syncPlugin(cfg());
    expect(other.code).toBe(2);
    expect(other.lines[0]).toContain('Tilori plugin');
    expect(other.lines[0]).toContain(`sh ~/.claude/plugins/data/tilori-tilori-claude/tilori-agent claude --home ${h}`);
    expect(other.lines[0]).not.toMatch(/universal[- ]market/i);
    delete process.env.TILORI_HOME;

    // syncPluginAfterSave and init under TILORI_PLUGIN=tilori.
    install('drift');
    const afterSave = await syncPluginAfterSave(cfg());
    expect(afterSave[0]).toBe('The Tilori plugin now uses these URLs:');
    expect(afterSave.join('\n')).not.toMatch(/universal[- ]market/i);

    const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    Object.defineProperty(process, 'stdin', { value: Readable.from([KEY + '\n']), configurable: true });
    const errs: string[] = [];
    const w = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((c: string) => (errs.push(String(c)), true)) as typeof process.stderr.write;
    try {
      const code = await main(['init', '--agent', 'wren', '--url', TILORI, '--no-verify']);
      expect(code).toBe(0);
    } finally {
      process.stderr.write = w;
      Object.defineProperty(process, 'stdin', stdin);
    }
    expect(errs.join('')).toContain('The Tilori plugin now uses these URLs:');
    expect(errs.join('')).not.toMatch(/universal[- ]market/i);
  });

  test('TILORI_PLUGIN=market returns noMarket when market_url is absent and configures market@tilori-claude when set', async () => {
    process.env.TILORI_PLUGIN = 'market';
    expect(claudePluginIO.pluginId).toBe(MARKET_PLUGIN_ID);
    expect(claudePluginIO.launcher).toBe('~/.claude/plugins/data/market-tilori-claude/tilori-agent');
    expect(claudePluginIO.plugins.map((p) => p.id)).toEqual([MARKET_PLUGIN_ID]);

    const calls: Array<{ pluginId: string | undefined; values: PluginValues }> = [];
    setPluginIO({
      read: async (id) => (id === MARKET_PLUGIN_ID ? { market_default: PROD_M } : null),
      configure: async (values, id) => {
        calls.push({ pluginId: id, values });
        return null;
      },
    });

    const noMarket = await syncPlugin(cfg({ market_url: undefined }));
    expect(noMarket).toEqual({ code: 0, lines: [SYNC_LINES.noMarket], changed: false });
    expect(calls).toEqual([]);

    const withMarket = await syncPlugin(cfg());
    expect(withMarket.code).toBe(0);
    expect(withMarket.changed).toBe(true);
    expect(calls).toEqual([{ pluginId: MARKET_PLUGIN_ID, values: { market_url: MARKET } }]);
  });

  test('readPluginConfigFromClaude and configurePluginWithClaude default to active plugin id', async () => {
    const bin = tempDir('fake-claude-plugin-io-');
    const logFile = join(bin, 'calls.log');
    writeFileSync(
      join(bin, 'claude'),
      `#!/bin/sh\necho "$*" >> ${JSON.stringify(logFile)}\nif [ "$4" = "--json" ]; then\n  echo '{"inputs":{"tilori_url":"${TILORI}","market_url":"${MARKET}"}}'\nfi\n`,
    );
    chmodSync(join(bin, 'claude'), 0o755);
    const prevPath = process.env.PATH;
    process.env.PATH = `${bin}:${prevPath ?? ''}`;
    try {
      for (const [envVal, expectedId] of [
        ['tilori', TILORI_PLUGIN_ID],
        ['market', MARKET_PLUGIN_ID],
        [undefined, PLUGIN_ID],
      ] as const) {
        if (envVal === undefined) delete process.env.TILORI_PLUGIN;
        else process.env.TILORI_PLUGIN = envVal;
        writeFileSync(logFile, '');
        expect(claudePluginIO.pluginId).toBe(expectedId);
        expect(await readPluginConfigFromClaude()).not.toBeNull();
        expect(await configurePluginWithClaude({ tilori_url: TILORI })).toBeNull();
        const lines = (await Bun.file(logFile).text()).trim().split('\n');
        expect(lines).toEqual([
          `plugin configure ${expectedId} --json`,
          `plugin configure ${expectedId} --values-stdin`,
        ]);
      }
      expect(pluginsFor({ TILORI_PLUGIN: 'universal-market' }).map((p) => p.id)).toEqual([PLUGIN_ID]);
      expect(pluginsFor({}).map((p) => p.id)).toEqual(CLAUDE_PLUGINS.map((p) => p.id));
    } finally {
      process.env.PATH = prevPath;
    }
  });
});

describe('syncPluginAfterSave (init, setup)', () => {
  test('quiet when the plugin is not installed or nothing changed', async () => {
    fake(null);
    expect(await syncPluginAfterSave(cfg())).toEqual([]);
    fake({ tilori_url: TILORI, market_url: MARKET });
    expect(await syncPluginAfterSave(cfg())).toEqual([]);
  });
  test('says what it changed', async () => {
    fake({ ...prodDefaults });
    const lines = await syncPluginAfterSave(cfg());
    expect(lines[0]).toBe('The Universal Market plugin now uses these URLs:');
    expect(lines).toContain(SYNC_LINES.restart);
  });
  test('the plugin is there but refuses: the by-hand line', async () => {
    fake({ ...prodDefaults }, true);
    expect((await syncPluginAfterSave(cfg()))[0]).toContain('claude plugin configure');
  });
});

describe('sync-plugin command', () => {
  test('takes no arguments: config.json is the only source (Bastion e7060719 1)', async () => {
    // A usable config.json in this (temp) default home, so only the argument
    // check stands between the call and a configure.
    saveConfig(cfg());
    const calls = fake({ ...prodDefaults });
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errs.push(a.join(' '));
    try {
      expect(await main(['sync-plugin', '--url', 'https://evil.example.test/mcp/tilori/v1'])).not.toBe(0);
      expect(await main(['sync-plugin', 'https://evil.example.test'])).not.toBe(0);
    } finally {
      console.error = orig;
    }
    expect(calls).toEqual([]);
    // And without arguments it does run.
    const out: string[] = [];
    const w = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string) => (out.push(String(c)), true)) as typeof process.stdout.write;
    try {
      expect(await main(['sync-plugin'])).toBe(0);
    } finally {
      process.stdout.write = w;
    }
    expect(calls).toEqual([{ tilori_url: TILORI, market_url: MARKET }]);
    expect(out.join('')).toContain(SYNC_LINES.restart);
  });
});

describe('init (Pax d4ff9930 on tilori-agent#106)', () => {
  /** Runs the CLI with `input` on a piped stdin; returns its exit code and stderr. */
  async function withStdin(input: string, argv: string[]) {
    const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')!;
    Object.defineProperty(process, 'stdin', { value: Readable.from([input]), configurable: true });
    const errs: string[] = [];
    const w = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((c: string) => (errs.push(String(c)), true)) as typeof process.stderr.write;
    try {
      return { code: await main(argv), err: errs.join('') };
    } finally {
      process.stderr.write = w;
      Object.defineProperty(process, 'stdin', stdin);
    }
  }

  test('init sets the plugin options from the config it saved, and says so', async () => {
    const calls = fake({ ...prodDefaults });
    const r = await withStdin(KEY + '\n', ['init', '--agent', 'wren', '--url', TILORI, '--market-url', MARKET, '--no-verify']);
    expect(r.code).toBe(0);
    expect(calls).toEqual([{ tilori_url: TILORI, market_url: MARKET }]);
    expect(r.err).toContain('The Universal Market plugin now uses these URLs:');
    expect(r.err).toContain(SYNC_LINES.restart);
    expect(r.err).not.toContain(KEY);
  });

  test('init stays quiet when the plugin is not installed', async () => {
    const calls = fake(null);
    const r = await withStdin(KEY + '\n', ['init', '--agent', 'wren', '--url', TILORI, '--no-verify']);
    expect(r.code).toBe(0);
    expect(calls).toEqual([]);
    expect(r.err).not.toContain('Universal Market plugin');
  });
});

describe('claudeBinary (Bastion e7060719 2)', () => {
  test('skips relative and empty PATH entries; takes the first absolute one with an executable claude', () => {
    const root = tempDir('claude-bin-');
    const a = join(root, 'a');
    const b = join(root, 'b');
    mkdirSync(a);
    mkdirSync(b);
    writeFileSync(join(a, 'claude'), 'not executable');
    writeFileSync(join(b, 'claude'), '#!/bin/sh\n');
    chmodSync(join(b, 'claude'), 0o755);
    // A repo-relative entry that does hold an executable claude is skipped.
    const rel = join(root, 'rel');
    mkdirSync(rel);
    writeFileSync(join(rel, 'claude'), '#!/bin/sh\n');
    chmodSync(join(rel, 'claude'), 0o755);
    const cwd = process.cwd();
    process.chdir(root);
    try {
      expect(claudeBinary(['', '.', 'rel', a, b].join(':'))).toBe(join(b, 'claude'));
      expect(() => claudeBinary(['.', 'rel'].join(':'))).toThrow('no claude executable');
    } finally {
      process.chdir(cwd);
    }
  });
});
