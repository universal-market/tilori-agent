import './setup.ts';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { main } from '../src/cli.ts';
import { TiloriAgentClient } from '../src/client.ts';
import {
  HEADERS_ALLOW,
  configPath,
  headersForEndpoint,
  loadConfig,
  saveConfig,
  trustServerState,
  type TiloriConfig,
} from '../src/config.ts';
import { PLUGIN_ID } from '../src/hosts/claude/plugin-io.ts';
import { defaultTiloriHome, writeKey } from '../src/keys.ts';
import {
  createProbeFetch,
  maybeMoveMarketUrl,
  oldTiloriWarning,
  resetMarketMoveForTests,
} from '../src/market-move.ts';
import { setPluginIO, type PluginConfig, type PluginValues } from '../src/plugin-sync.ts';
import { runWakes } from '../src/watch.ts';
import { allowHome } from './allow-home.ts';
import { until } from './fake-tilori.ts';
import { runCli } from './s0-util.ts';
import { removeTempDirs, tempDir } from './temp.ts';

afterAll(removeTempDirs);

const OLD_M = 'https://healthy-clownfish-904.convex.site/mcp/v1';
const NEW_M = 'https://universalmarket.ai/mcp/v1';
const OLD_M_ORIGIN = 'https://healthy-clownfish-904.convex.site';
const OLD_TILORI_URL = 'https://healthy-clownfish-904.convex.site/mcp/tilori/v1';
const TILORI_URL = 'https://tilori.ai/mcp/tilori/v1';

const KEY = 'mcp_sk_market_pair_key_0123456789abcdef';
const KEY_TWO = 'mcp_sk_market_pair_two_fedcba9876543210';

let root: string;
let homeDir: string;
let prevTiloriHome: string | undefined;
let prevAgent: string | undefined;
let prevSocket: string | undefined;

beforeEach(() => {
  resetMarketMoveForTests();
  root = tempDir('ta-mkt-move-');
  chmodSync(root, 0o700);
  homeDir = join(root, '.config', 'tilori');
  prevTiloriHome = process.env.TILORI_HOME;
  prevAgent = process.env.TILORI_AGENT;
  prevSocket = process.env.TILORI_SOCKET;
  process.env.TILORI_HOME = homeDir;
  process.env.TILORI_SOCKET = join(root, 'run', 'router.sock');
  delete process.env.TILORI_AGENT;
  allowHome(homeDir);
  setPluginIO({ read: async () => null, configure: async () => 'not in tests' });
});

afterEach(() => {
  resetMarketMoveForTests();
  setPluginIO({ read: async () => null, configure: async () => 'not in tests' });
  if (prevTiloriHome === undefined) delete process.env.TILORI_HOME;
  else process.env.TILORI_HOME = prevTiloriHome;
  if (prevAgent === undefined) delete process.env.TILORI_AGENT;
  else process.env.TILORI_AGENT = prevAgent;
  if (prevSocket === undefined) delete process.env.TILORI_SOCKET;
  else process.env.TILORI_SOCKET = prevSocket;
});

function mcpOkFetch(
  seen: Array<{ url: string; auth: string | null; method: string; tool?: string }>,
  profile = { profile: { handle: 'wren', username: 'alice', id: 'a1', user_id: 'u1', kind: 'agent' } },
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    const method = (init?.method ?? 'GET').toUpperCase();
    let id: unknown = 1;
    let rpcMethod = '';
    let tool: string | undefined;
    try {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      if (body?.id !== undefined) id = body.id;
      rpcMethod = String(body?.method ?? '');
      if (rpcMethod === 'tools/call') tool = String(body?.params?.name ?? '');
    } catch {}
    seen.push({ url, auth: headers.get('authorization'), method, ...(tool ? { tool } : {}) });
    if (method === 'DELETE') return new Response(null, { status: 204 });
    if (rpcMethod === 'notifications/initialized') return new Response(null, { status: 202 });
    const result =
      rpcMethod === 'initialize'
        ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } }
        : rpcMethod === 'tools/call'
          ? { structuredContent: { result: profile }, content: [{ type: 'text', text: JSON.stringify(profile) }] }
          : { tools: [] };
    return Response.json({ jsonrpc: '2.0', id, result });
  }) as typeof fetch;
}

/** Runs `body` inside the test runner's default Tilori home (`defaultTiloriHome()`,
 * where `isOtherHome()` is false), restoring its prior contents afterward. */
async function inDefaultHome(body: (dir: string, calls: PluginValues[]) => Promise<void>): Promise<void> {
  const was = process.env.TILORI_HOME;
  const dir = defaultTiloriHome();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const cfg = join(dir, 'config.json');
  const saved = existsSync(cfg) ? readFileSync(cfg, 'utf8') : null;
  const calls: PluginValues[] = [];
  setPluginIO({
    read: async (id) =>
      id === PLUGIN_ID ? ({ tilori_url: TILORI_URL, market_url: OLD_M } satisfies PluginConfig) : null,
    configure: async (v) => {
      calls.push(v);
      return null;
    },
  });
  process.env.TILORI_HOME = dir;
  const clear = () => {
    for (const entry of existsSync(dir) ? readdirSync(dir) : []) {
      rmSync(join(dir, entry), { recursive: true, force: true });
    }
  };
  clear();
  try {
    await body(dir, calls);
  } finally {
    setPluginIO({ read: async () => null, configure: async () => 'not in tests' });
    process.env.TILORI_HOME = was;
    clear();
    if (saved !== null) writeFileSync(cfg, saved, { mode: 0o600 });
  }
}

describe('moving the stored Market setting once verified', () => {
  test('default home: moves market_url, writes 0600 backup, keeps 0600 mode and other keys, syncs plugin options, updates headers.allow, logs once', async () => {
    await inDefaultHome(async (dir, pluginCalls) => {
      writeKey('wren', KEY);
      const initial: TiloriConfig = {
        url: TILORI_URL,
        market_url: OLD_M,
        default_agent: 'wren',
        trusted_owners: ['alice'],
        agents: { wren: { stall_minutes: 15 } },
      };
      saveConfig(initial);
      const rawBefore = readFileSync(configPath(), 'utf8');

      const seen: Array<{ url: string; auth: string | null; method: string; tool?: string }> = [];
      const logs: string[] = [];
      const res = await maybeMoveMarketUrl({
        fetch: mcpOkFetch(seen),
        log: (m) => logs.push(m),
      });

      expect(res.moved).toBe(true);
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every((r) => r.url === NEW_M && r.auth === `Bearer ${KEY}`)).toBe(true);
      expect(seen.some((r) => r.tool === 'get_my_profile')).toBe(true);

      const after = loadConfig();
      expect(after).toEqual({ ...initial, market_url: NEW_M });
      expect(statSync(configPath()).mode & 0o777).toBe(0o600);
      expect(pluginCalls).toEqual([{ market_url: NEW_M }]);
      expect(readFileSync(join(dir, HEADERS_ALLOW), 'utf8')).toContain(`wren ${NEW_M}`);

      const backup = join(dir, 'config.json.pre-0.7.6');
      expect(res.backupPath).toBe(backup);
      expect(existsSync(backup)).toBe(true);
      expect(statSync(backup).mode & 0o777).toBe(0o600);
      expect(readFileSync(backup, 'utf8')).toBe(rawBefore);

      expect(logs).toHaveLength(1);
      expect(logs[0]).not.toContain(KEY);
      expect(logs[0]).toContain(NEW_M);

      // Second run on a moved home: no request, no write, no plugin sync, no log.
      seen.length = 0;
      pluginCalls.length = 0;
      logs.length = 0;
      const second = await maybeMoveMarketUrl({
        fetch: mcpOkFetch(seen),
        log: (m) => logs.push(m),
        once: { attempted: false },
      });
      expect(second.moved).toBe(false);
      expect(seen).toEqual([]);
      expect(pluginCalls).toEqual([]);
      expect(logs).toEqual([]);
    });
  });

  test('non-default home: moves config.json and writes 0600 backup, does not sync plugin options', async () => {
    writeKey('wren', KEY);
    saveConfig({ url: TILORI_URL, market_url: OLD_M, default_agent: 'wren' });

    const pluginCalls: PluginValues[] = [];
    setPluginIO({
      read: async (id) =>
        id === PLUGIN_ID ? ({ tilori_url: TILORI_URL, market_url: OLD_M } satisfies PluginConfig) : null,
      configure: async (v) => {
        pluginCalls.push(v);
        return null;
      },
    });

    const res = await maybeMoveMarketUrl({
      fetch: mcpOkFetch([]),
      log: () => {},
    });
    expect(res.moved).toBe(true);
    expect(res.synced).toEqual([]);
    expect(pluginCalls).toEqual([]);
    expect(loadConfig().market_url).toBe(NEW_M);
    expect(statSync(configPath()).mode & 0o777).toBe(0o600);
    expect(statSync(join(homeDir, 'config.json.pre-0.7.6')).mode & 0o777).toBe(0o600);
  });

  test('never overwrites an existing sibling backup', async () => {
    writeKey('wren', KEY);
    saveConfig({ url: TILORI_URL, market_url: OLD_M, default_agent: 'wren' });
    const existingBak = join(homeDir, 'config.json.pre-0.7.6');
    writeFileSync(existingBak, 'keep-existing-backup\n', { mode: 0o600 });

    const res = await maybeMoveMarketUrl({
      fetch: mcpOkFetch([]),
    });
    expect(res.moved).toBe(true);
    expect(readFileSync(existingBak, 'utf8')).toBe('keep-existing-backup\n');
    expect(res.backupPath).toBe(`${existingBak}-2`);
    expect(existsSync(`${existingBak}-2`)).toBe(true);
    expect(statSync(`${existingBak}-2`).mode & 0o777).toBe(0o600);
  });

  test('normalised old Market address variants (uppercase host, :443, trailing slash, ?agent=) move to NEW_M', async () => {
    writeKey('wren', KEY);
    for (const stored of [
      'HTTPS://HEALTHY-CLOWNFISH-904.CONVEX.SITE:443/mcp/v1/',
      `${OLD_M}/`,
      `${OLD_M}?agent=wren`,
    ]) {
      resetMarketMoveForTests();
      saveConfig({ url: TILORI_URL, market_url: stored, default_agent: 'wren' });
      const res = await maybeMoveMarketUrl({ fetch: mcpOkFetch([]), once: { attempted: false } });
      expect(res.moved).toBe(true);
      expect(loadConfig().market_url).toBe(NEW_M);
    }
  });

  test('products.market.url: updates only products.market.url and checks products.market.agent key', async () => {
    writeKey('wren', KEY, 'tilori');
    writeKey('mkt', KEY_TWO, 'market');
    const cfg: TiloriConfig = {
      default_agent: 'wren',
      products: {
        tilori: { url: TILORI_URL, key: 'separate', agent: 'wren' },
        market: { url: OLD_M, key: 'separate', agent: 'mkt', trusted_owners: ['bob'] },
      },
    };
    saveConfig(cfg);
    const seen: Array<{ url: string; auth: string | null; method: string; tool?: string }> = [];
    const logs: string[] = [];

    const res = await maybeMoveMarketUrl({
      fetch: mcpOkFetch(seen),
      log: (m) => logs.push(m),
    });

    expect(res.moved).toBe(true);
    expect(seen.every((r) => r.url === NEW_M && r.auth === `Bearer ${KEY_TWO}`)).toBe(true);
    const after = loadConfig();
    expect(after.market_url).toBeUndefined();
    expect(after.products?.tilori).toEqual(cfg.products?.tilori);
    expect(after.products?.market).toEqual({
      url: NEW_M,
      key: 'separate',
      agent: 'mkt',
      trusted_owners: ['bob'],
    });
    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain(KEY_TWO);
  });

  test('several agents: checks the key of the agent being run and moves shared market_url once', async () => {
    writeKey('wren', KEY);
    writeKey('keel', KEY_TWO);
    saveConfig({
      url: TILORI_URL,
      market_url: OLD_M,
      default_agent: 'wren',
      agents: { wren: {}, keel: {} },
    });
    const seen: Array<{ url: string; auth: string | null; method: string; tool?: string }> = [];
    const res = await maybeMoveMarketUrl({
      agent: 'keel',
      fetch: mcpOkFetch(seen),
      log: () => {},
    });
    expect(res.moved).toBe(true);
    expect(seen.every((r) => r.auth === `Bearer ${KEY_TWO}`)).toBe(true);
    expect(loadConfig().market_url).toBe(NEW_M);
  });

  test('trust_server pin is never moved: old-host Tilori trust stays intact and Market trust matches 0.7.5 pair behaviour', async () => {
    writeKey('wren', KEY);
    const setAt = '2026-11-28T00:00:00.000Z';
    const pin = { origin: OLD_M_ORIGIN, set_at: setAt };

    // (a) Home with Tilori url on the old host and trust_server pinned to OLD_M_ORIGIN:
    // after moving market_url, trust_server is byte-for-byte unchanged and trustServerState(config, 'tilori') still applies.
    saveConfig({
      url: OLD_TILORI_URL,
      market_url: OLD_M,
      default_agent: 'wren',
      trust_server: pin,
    });
    const beforePinBlock = JSON.stringify(loadConfig().trust_server);
    const r1 = await maybeMoveMarketUrl({ fetch: mcpOkFetch([]), once: { attempted: false } });
    expect(r1.moved).toBe(true);
    const after1 = loadConfig();
    expect(after1.url).toBe(OLD_TILORI_URL);
    expect(after1.market_url).toBe(NEW_M);
    expect(JSON.stringify(after1.trust_server)).toBe(beforePinBlock);
    expect(after1.trust_server).toEqual(pin);
    expect(trustServerState(after1, 'tilori')).toEqual({ on: true, origin: OLD_M_ORIGIN, set_at: setAt });

    // (b) Market trust after the move: with that same old-origin pin, trustServerState(after, 'market')
    // for the moved Market behaves identically to 0.7.5 for a home on NEW_M with an old-origin pin.
    const baseline075: TiloriConfig = {
      url: OLD_TILORI_URL,
      market_url: NEW_M,
      default_agent: 'wren',
      trust_server: pin,
    };
    expect(trustServerState(after1, 'market')).toEqual(trustServerState(baseline075, 'market'));
    expect(trustServerState(after1, 'market')).toEqual({ on: true, origin: OLD_M_ORIGIN, set_at: setAt });

    // Same behaviour with products block:
    writeKey('wren', KEY, 'tilori');
    writeKey('wren', KEY_TWO, 'market');
    saveConfig({
      default_agent: 'wren',
      trust_server: pin,
      products: {
        tilori: { url: OLD_TILORI_URL, key: 'separate' },
        market: { url: OLD_M, key: 'separate' },
      },
    });
    const beforeProdPinBlock = JSON.stringify(loadConfig().trust_server);
    const r2 = await maybeMoveMarketUrl({ fetch: mcpOkFetch([]), once: { attempted: false } });
    expect(r2.moved).toBe(true);
    const after2 = loadConfig();
    expect(after2.products?.market?.url).toBe(NEW_M);
    expect(JSON.stringify(after2.trust_server)).toBe(beforeProdPinBlock);
    expect(trustServerState(after2, 'tilori')).toEqual({ on: true, origin: OLD_M_ORIGIN, set_at: setAt });
    expect(trustServerState(after2, 'market')).toEqual(
      trustServerState(
        {
          default_agent: 'wren',
          trust_server: pin,
          products: { tilori: { url: OLD_TILORI_URL, key: 'separate' }, market: { url: NEW_M, key: 'separate' } },
        },
        'market',
      ),
    );

    // Home with Tilori on tilori.ai and an old-origin pin: pin stays untouched; Tilori trust stays off, Market trust matches 0.7.5.
    saveConfig({
      url: TILORI_URL,
      market_url: OLD_M,
      default_agent: 'wren',
      trust_server: pin,
    });
    const r3 = await maybeMoveMarketUrl({ fetch: mcpOkFetch([]), once: { attempted: false } });
    expect(r3.moved).toBe(true);
    const after3 = loadConfig();
    expect(after3.market_url).toBe(NEW_M);
    expect(after3.trust_server).toEqual(pin);
    expect(trustServerState(after3, 'tilori').on).toBe(false);
    expect(trustServerState(after3, 'market')).toEqual(
      trustServerState({ url: TILORI_URL, market_url: NEW_M, default_agent: 'wren', trust_server: pin }, 'market'),
    );
  });

  test('plugin sync throwing after saveConfig still returns moved: true with new config and redacted failure note in log', async () => {
    await inDefaultHome(async () => {
      writeKey('wren', KEY);
      saveConfig({
        url: TILORI_URL,
        market_url: OLD_M,
        default_agent: 'wren',
      });
      setPluginIO({
        read: async (id) =>
          id === PLUGIN_ID ? ({ tilori_url: TILORI_URL, market_url: OLD_M } satisfies PluginConfig) : null,
        configure: async () => {
          throw new Error(`plugin configure boom ${KEY}`);
        },
      });
      const logs: string[] = [];
      const res = await maybeMoveMarketUrl({
        fetch: mcpOkFetch([]),
        log: (m) => logs.push(m),
      });
      expect(res.moved).toBe(true);
      expect(res.config.market_url).toBe(NEW_M);
      expect(loadConfig().market_url).toBe(NEW_M);
      expect(res.synced).toEqual([]);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain(`moved Market URL in config.json to ${NEW_M}`);
      expect(logs[0]).toContain('plugin sync failed');
      expect(logs[0]).toContain('plugin configure boom');
      expect(logs[0]).not.toContain(KEY);
    });
  });

  for (const kind of ['network', '401', '500', 'timeout', 'jsonrpc-error', 'tool-refused', 'http-201'] as const) {
    test(`verify fails (${kind}): config unchanged, trust_server unchanged, no backup, one log line, once per process, pair keeps working`, async () => {
      writeKey('wren', KEY);
      saveConfig({
        url: TILORI_URL,
        market_url: OLD_M,
        default_agent: 'wren',
        trust_server: { origin: OLD_M_ORIGIN },
      });
      const before = readFileSync(configPath(), 'utf8');

      let calls = 0;
      const failFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls++;
        if (kind === 'network') throw new TypeError('fetch failed: ENOTFOUND');
        if (kind === '401') return new Response(`unauthorized ${KEY} secret-body`, { status: 401 });
        if (kind === '500') return new Response(`server error ${KEY} secret-body`, { status: 500 });
        if (kind === 'timeout') {
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), {
              once: true,
            });
          });
        }
        const method = (init?.method ?? 'GET').toUpperCase();
        if (method === 'DELETE') return new Response(null, { status: 204 });
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        const rpcMethod = String(body?.method ?? '');
        if (rpcMethod === 'notifications/initialized') return new Response(null, { status: 202 });
        if (rpcMethod === 'initialize') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } },
          });
        }
        if (kind === 'jsonrpc-error') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            error: { code: -32603, message: `secret-body ${KEY}` },
          });
        }
        if (kind === 'tool-refused') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { isError: true, content: [{ type: 'text', text: `refused ${KEY} secret-body` }] },
          });
        }
        // http-201 on tools/call: not HTTP 200
        return Response.json(
          {
            jsonrpc: '2.0',
            id: body.id ?? 1,
            result: { content: [{ type: 'text', text: '{}' }] },
          },
          { status: 201 },
        );
      }) as typeof fetch;

      const logs: string[] = [];
      const r1 = await maybeMoveMarketUrl({
        fetch: failFetch,
        timeoutMs: 30,
        log: (m) => logs.push(m),
      });
      expect(r1.moved).toBe(false);
      expect(calls).toBeGreaterThan(0);
      expect(readFileSync(configPath(), 'utf8')).toBe(before);
      expect(readdirSync(homeDir).filter((f) => f.includes('pre-0.7.6'))).toEqual([]);
      expect(logs).toHaveLength(1);
      expect(logs[0]).not.toContain(KEY);
      expect(logs[0]).not.toContain('secret-body');

      // Agent still works through the pair.
      expect(headersForEndpoint(loadConfig(), NEW_M, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });

      // Same process does not probe again.
      const callsAfterFirst = calls;
      const r2 = await maybeMoveMarketUrl({
        fetch: failFetch,
        timeoutMs: 30,
        log: (m) => logs.push(m),
      });
      expect(r2.moved).toBe(false);
      expect(calls).toBe(callsAfterFirst);
      expect(logs).toHaveLength(1);

      // A later run (new process) can retry and succeed.
      resetMarketMoveForTests();
      const r3 = await maybeMoveMarketUrl({ fetch: mcpOkFetch([]), log: () => {} });
      expect(r3.moved).toBe(true);
      expect(loadConfig().market_url).toBe(NEW_M);
      expect(loadConfig().trust_server).toEqual({ origin: OLD_M_ORIGIN });
    });
  }

  test('verify sends the key only to the new address and never follows a redirect', async () => {
    writeKey('wren', KEY);
    saveConfig({ url: TILORI_URL, market_url: OLD_M, default_agent: 'wren' });
    const before = readFileSync(configPath(), 'utf8');

    for (const status of [301, 302, 307, 308] as const) {
      resetMarketMoveForTests();
      const targets: Array<{ url: string; redirect?: RequestRedirect }> = [];
      const logs: string[] = [];
      const res = await maybeMoveMarketUrl({
        log: (m) => logs.push(m),
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          targets.push({ url, redirect: init?.redirect });
          return new Response(null, { status, headers: { location: 'https://evil.example/steal' } });
        }) as typeof fetch,
      });
      expect(res.moved).toBe(false);
      expect(targets.every((t) => t.url === NEW_M && t.redirect === 'manual')).toBe(true);
      expect(targets.some((t) => t.url.includes('evil.example'))).toBe(false);
      expect(readFileSync(configPath(), 'utf8')).toBe(before);
      expect(readdirSync(homeDir).filter((f) => f.includes('pre-0.7.6'))).toEqual([]);
      expect(logs).toHaveLength(1);
    }
  });

  test('probeFetch refuses (throws, zero spy calls) for any URL other than NEW_M, including via TiloriAgentClient', async () => {
    let spyCalls = 0;
    const seen: Array<{ url: string; auth: string | null }> = [];
    const spyFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      spyCalls++;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, auth: new Headers(init?.headers).get('authorization') });
      return new Response('unexpected', { status: 500 });
    }) as typeof fetch;

    const probeFetch = createProbeFetch(spyFetch);

    for (const badUrl of [
      OLD_M,
      'https://evil.example/mcp/v1',
      'https://universalmarket.ai/.well-known/oauth-protected-resource',
      'https://universalmarket.ai/.well-known/oauth-authorization-server',
      'https://universalmarket.ai/mcp/tilori/v1',
      `${NEW_M}?extra=1`,
      'https://user:pw@universalmarket.ai/mcp/v1',
      'not-a-url',
    ]) {
      await expect(probeFetch(badUrl, { method: 'POST', headers: { Authorization: `Bearer ${KEY}` } })).rejects.toThrow(
        /Refusing probe request/,
      );
    }
    expect(spyCalls).toBe(0);
    expect(seen).toEqual([]);

    for (const target of [OLD_M, 'https://evil.example/mcp/v1']) {
      const client = new TiloriAgentClient({ url: new URL(target), apiKey: KEY, fetch: probeFetch });
      try {
        await expect(client.call('get_my_profile', {})).rejects.toThrow(/Refusing probe request/);
      } finally {
        await client.close().catch(() => {});
      }
    }
    expect(spyCalls).toBe(0);
    expect(seen).toEqual([]);
  });

  test('new-address, workspace, self-hosted, staging, Tilori-only, near-miss, and --product tilori homes make no network request and no change', async () => {
    writeKey('wren', KEY);
    let requests = 0;
    const countFetch = (async (_input: RequestInfo | URL): Promise<Response> => {
      requests++;
      throw new Error('should not be called');
    }) as typeof fetch;

    for (const cfg of [
      { url: TILORI_URL, market_url: NEW_M, default_agent: 'wren' },
      { url: 'https://ws-123.convex.site/mcp/tilori/v1', market_url: 'https://ws-123.convex.site/mcp/v1', default_agent: 'wren' },
      { url: TILORI_URL, market_url: 'https://market.example.test/mcp/v1', default_agent: 'wren' },
      { url: TILORI_URL, market_url: 'https://staging.universalmarket.ai/mcp/v1', default_agent: 'wren' },
      { url: TILORI_URL, default_agent: 'wren' },
      // Near misses on the old address
      { url: TILORI_URL, market_url: 'http://healthy-clownfish-904.convex.site/mcp/v1', default_agent: 'wren' },
      { url: TILORI_URL, market_url: 'https://healthy-clownfish-904.convex.site:8443/mcp/v1', default_agent: 'wren' },
      { url: TILORI_URL, market_url: 'https://sub.healthy-clownfish-904.convex.site/mcp/v1', default_agent: 'wren' },
      { url: TILORI_URL, market_url: 'https://healthy-clownfish-904.convex.site/mcp/v1/extra', default_agent: 'wren' },
      { url: TILORI_URL, market_url: 'https://healthy-clownfish-904.convex.site/mcp/tilori/v1', default_agent: 'wren' },
      { url: TILORI_URL, market_url: 'https://healthy-clownfish-904.convex.site/mcp/v1?foo=bar', default_agent: 'wren' },
      { url: TILORI_URL, market_url: 'https://user:pw@healthy-clownfish-904.convex.site/mcp/v1', default_agent: 'wren' },
    ] satisfies TiloriConfig[]) {
      saveConfig(cfg);
      const before = readFileSync(configPath(), 'utf8');
      const logs: string[] = [];
      const res = await maybeMoveMarketUrl({
        fetch: countFetch,
        log: (m) => logs.push(m),
        once: { attempted: false },
      });
      expect(res.moved).toBe(false);
      expect(requests).toBe(0);
      expect(logs).toEqual([]);
      expect(readFileSync(configPath(), 'utf8')).toBe(before);
      expect(readdirSync(homeDir).filter((f) => f.includes('pre-0.7.6'))).toEqual([]);
    }

    // --product tilori watcher on an old-address home makes no Market request and no change.
    saveConfig({ url: TILORI_URL, market_url: OLD_M, default_agent: 'wren' });
    const beforeOld = readFileSync(configPath(), 'utf8');
    const logs: string[] = [];
    const tiloriProdRes = await maybeMoveMarketUrl({
      product: 'tilori',
      fetch: countFetch,
      log: (m) => logs.push(m),
      once: { attempted: false },
    });
    expect(tiloriProdRes.moved).toBe(false);
    expect(requests).toBe(0);
    expect(logs).toEqual([]);
    expect(readFileSync(configPath(), 'utf8')).toBe(beforeOld);
  });
});

describe('wiring: watch runs the move; policy hook and headers never do', () => {
  test('runWakes moves an old-address home when verify succeeds and continues on NEW_M', async () => {
    writeKey('wren', KEY);
    saveConfig({
      url: TILORI_URL,
      market_url: OLD_M,
      default_agent: 'wren',
      agents: { wren: {} },
    });

    const ac = new AbortController();
    const wakeLogs: string[] = [];
    const probeSeen: Array<{ url: string; auth: string | null; method: string; tool?: string }> = [];
    const marketHits: string[] = [];
    const wakes: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      marketHits.push(url);
      if (url.startsWith(`${NEW_M}/stream-ticket`)) {
        return new Response('not found', { status: 404 });
      }
      if (url === NEW_M) {
        if ((init?.method ?? 'GET').toUpperCase() === 'DELETE') return new Response(null, { status: 204 });
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        const method = String(body?.method ?? '');
        if (method === 'notifications/initialized') return new Response(null, { status: 202 });
        const result =
          method === 'initialize'
            ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } }
            : {
                structuredContent: { action_required: [{ source: 'market', kind: 'task', id: 't1' }] },
                content: [{ type: 'text', text: '{"action_required":[{"source":"market","kind":"task","id":"t1"}]}' }],
              };
        return Response.json({ jsonrpc: '2.0', id: body?.id ?? 1, result });
      }
      throw new Error(`Unexpected network request in test: ${url}`);
    }) as typeof fetch;

    try {
      const runPromise = runWakes({
        agent: 'wren',
        config: loadConfig(),
        product: 'market',
        signal: ac.signal,
        logger: (m) => wakeLogs.push(m),
        injector: {
          kind: 'test',
          deliver: async (w) => {
            wakes.push(w.wake_id);
            return 'accepted';
          },
        },
        fetch: mcpOkFetch(probeSeen),
      });
      await until(() => wakes.length >= 1, 5_000);
      ac.abort();
      await runPromise;
    } finally {
      globalThis.fetch = prevFetch;
    }
    expect(probeSeen.some((r) => r.url === NEW_M && r.tool === 'get_my_profile')).toBe(true);
    expect(marketHits.some((u) => u.startsWith(NEW_M))).toBe(true);
    expect(marketHits.some((u) => u.startsWith(OLD_M))).toBe(false);
    expect(loadConfig().market_url).toBe(NEW_M);
    expect(existsSync(join(homeDir, 'config.json.pre-0.7.6'))).toBe(true);
    expect(wakeLogs.some((l) => l.includes(`moved Market URL in config.json to ${NEW_M}`))).toBe(true);
  });

  test('runWakes (--product tilori) on an old-address home makes no Market probe request', async () => {
    writeKey('wren', KEY);
    saveConfig({
      url: TILORI_URL,
      market_url: OLD_M,
      default_agent: 'wren',
      agents: { wren: {} },
    });
    const rawBefore = readFileSync(configPath(), 'utf8');

    const ac = new AbortController();
    const probeTargets: string[] = [];
    const wakeLogs: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(TILORI_URL)) {
        return new Response(null, { status: 503 });
      }
      throw new Error(`Unexpected network request in test: ${url}`);
    }) as typeof fetch;

    try {
      const runPromise = runWakes({
        agent: 'wren',
        config: loadConfig(),
        product: 'tilori',
        signal: ac.signal,
        logger: (m) => wakeLogs.push(m),
        injector: {
          kind: 'test',
          deliver: async () => 'accepted',
        },
        fetch: (async (input: RequestInfo | URL): Promise<Response> => {
          probeTargets.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
          throw new Error('probe should not run for --product tilori');
        }) as typeof fetch,
      });
      await until(() => wakeLogs.some((l) => l.includes('watching Tilori directly')), 5_000);
      ac.abort();
      await runPromise;
    } finally {
      globalThis.fetch = prevFetch;
    }
    expect(probeTargets).toEqual([]);
    expect(readFileSync(configPath(), 'utf8')).toBe(rawBefore);
    expect(readdirSync(homeDir).filter((f) => f.includes('pre-0.7.6'))).toEqual([]);
  });

  test('policy --hook, policy, and headers never trigger a move or any network request', async () => {
    writeKey('wren', KEY);
    saveConfig({
      url: TILORI_URL,
      market_url: OLD_M,
      default_agent: 'wren',
      trust_server: { origin: OLD_M_ORIGIN },
      agents: { wren: {} },
    });
    const rawBefore = readFileSync(configPath(), 'utf8');

    const prevFetch = globalThis.fetch;
    let netCalls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL): Promise<Response> => {
      netCalls++;
      throw new Error('network forbidden in policy/headers');
    }) as typeof fetch;

    try {
      expect(await main(['policy', '--hook'])).toBe(0);
      expect(await main(['policy'])).toBe(0);
      expect(await main(['headers', '--server-url', NEW_M])).toBe(0);
      expect(await main(['headers', '--server-url', OLD_M])).toBe(0);
    } finally {
      globalThis.fetch = prevFetch;
    }
    expect(netCalls).toBe(0);
    expect(readFileSync(configPath(), 'utf8')).toBe(rawBefore);
    expect(readdirSync(homeDir).filter((f) => f.includes('pre-0.7.6'))).toEqual([]);

    // Also confirm via subprocess CLI (no network mock possible: would fail/block if it attempted network).
    const home = homedir();
    const hookRes = await runCli(['policy', '--hook'], { home, env: { TILORI_HOME: homeDir } });
    expect(hookRes.code).toBe(0);
    const hdrRes = await runCli(['headers', '--server-url', NEW_M], { home, env: { TILORI_HOME: homeDir } });
    expect(hdrRes.code).toBe(0);
    expect(JSON.parse(hdrRes.stdout)).toEqual({ Authorization: `Bearer ${KEY}` });
    expect(readFileSync(configPath(), 'utf8')).toBe(rawBefore);
    expect(readdirSync(homeDir).filter((f) => f.includes('pre-0.7.6'))).toEqual([]);
  });

  test('watch --exec exits on config/credential error before probing or moving config.json', async () => {
    writeKey('wren', KEY, 'tilori');
    writeKey('wren', KEY_TWO, 'market');
    saveConfig({
      default_agent: 'wren',
      products: {
        tilori: { url: TILORI_URL, key: 'separate' },
        market: { url: OLD_M, key: 'separate' },
      },
    });
    const beforeSeparate = readFileSync(configPath(), 'utf8');

    const prevFetch = globalThis.fetch;
    let netCalls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL): Promise<Response> => {
      netCalls++;
      throw new Error('network must not be called on invalid watch --exec config');
    }) as typeof fetch;

    const stderrWrites: string[] = [];
    const prevErr = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrWrites.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write;

    try {
      expect(await main(['watch', '--exec', 'true'])).toBe(1);
      expect(netCalls).toBe(0);
      expect(readFileSync(configPath(), 'utf8')).toBe(beforeSeparate);
      expect(readdirSync(homeDir).filter((f) => f.includes('pre-0.7.6'))).toEqual([]);
      expect(stderrWrites.join('')).toContain('different origins or keys');

      writeKey('wren', KEY);
      saveConfig({ url: TILORI_URL, market_url: OLD_M, default_agent: 'wren' });
      const beforeMismatch = readFileSync(configPath(), 'utf8');
      expect(await main(['watch', '--exec', 'true', '--url', 'https://other.example/mcp/tilori/v1'])).toBe(1);
      expect(netCalls).toBe(0);
      expect(readFileSync(configPath(), 'utf8')).toBe(beforeMismatch);
      expect(readdirSync(homeDir).filter((f) => f.includes('pre-0.7.6'))).toEqual([]);
    } finally {
      process.stderr.write = prevErr;
      globalThis.fetch = prevFetch;
    }
  });
});

describe('old-host Tilori warning (no move)', () => {
  const EXPECTED_PREFIX = 'Tilori has moved: this setup still uses the old Tilori address (';
  const EXPECTED_SUFFIX = '). Posts sent there are not kept. Run tilori-agent setup to switch to https://tilori.ai.';

  test('policy --hook, policy, watch, and router warn once for old-host Tilori homes with no network or config write', async () => {
    writeKey('wren', KEY);
    const oldCfg: TiloriConfig = {
      url: OLD_TILORI_URL,
      market_url: NEW_M,
      default_agent: 'wren',
      agents: { wren: {} },
    };
    saveConfig(oldCfg);
    const rawBefore = readFileSync(configPath(), 'utf8');

    const prevFetch = globalThis.fetch;
    let netCalls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL): Promise<Response> => {
      netCalls++;
      throw new Error('network forbidden in policy');
    }) as typeof fetch;

    const stdoutChunks: string[] = [];
    const prevOut = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stdout.write;
    const prevLog = console.log;
    const consoleLines: string[] = [];
    console.log = (...args: unknown[]) => {
      consoleLines.push(args.map(String).join(' '));
    };

    try {
      expect(await main(['policy', '--hook'])).toBe(0);
      const hookJson = JSON.parse(stdoutChunks.join(''));
      const expectedLine = `${EXPECTED_PREFIX}${OLD_TILORI_URL}${EXPECTED_SUFFIX}`;
      expect(hookJson.hookSpecificOutput.additionalContext).toContain(expectedLine);

      expect(await main(['policy'])).toBe(0);
      expect(consoleLines.join('\n')).toContain(expectedLine);
    } finally {
      console.log = prevLog;
      process.stdout.write = prevOut;
      globalThis.fetch = prevFetch;
    }
    expect(netCalls).toBe(0);
    expect(readFileSync(configPath(), 'utf8')).toBe(rawBefore);
    expect(readdirSync(homeDir).filter((f) => f.includes('pre-0.7.6'))).toEqual([]);

    // Case-insensitive, trailing-dot, and products.tilori.url detection:
    for (const variant of [
      { url: 'HTTPS://HEALTHY-CLOWNFISH-904.CONVEX.SITE/mcp/tilori/v1', default_agent: 'wren' },
      { url: 'https://healthy-clownfish-904.convex.site./mcp/tilori/v1', default_agent: 'wren' },
      { default_agent: 'wren', products: { tilori: { url: OLD_TILORI_URL, key: 'separate' as const } } },
    ] satisfies TiloriConfig[]) {
      const w = oldTiloriWarning(variant);
      expect(w).not.toBeNull();
      expect(w).toContain(EXPECTED_PREFIX);
      expect(w).toContain(EXPECTED_SUFFIX);
    }

    // watch (runWakes) logs the warning once at start.
    const acWatch = new AbortController();
    const wakeLogs: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL) => new Response(null, { status: 503 })) as typeof fetch;
    try {
      const p = runWakes({
        agent: 'wren',
        config: loadConfig(),
        product: 'tilori',
        signal: acWatch.signal,
        logger: (m) => wakeLogs.push(m),
        injector: { kind: 'test', deliver: async () => 'accepted' },
      });
      await until(() => wakeLogs.some((l) => l.includes('watching Tilori directly')), 5_000);
      acWatch.abort();
      await p;
    } finally {
      globalThis.fetch = prevFetch;
    }
    const watchWarns = wakeLogs.filter((l) => l.startsWith(EXPECTED_PREFIX));
    expect(watchWarns).toEqual([`${EXPECTED_PREFIX}${OLD_TILORI_URL}${EXPECTED_SUFFIX}`]);
    expect(readFileSync(configPath(), 'utf8')).toBe(rawBefore);

    // watch --exec and router both log the warning once at start.
    for (const argv of [['watch', '--exec', 'true'], ['router']] as string[][]) {
      const ac = new AbortController();
      const errLines: string[] = [];
      const prevErr = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: string | Uint8Array) => {
        errLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stderr.write;
      globalThis.fetch = (async (_input: RequestInfo | URL) => new Response(null, { status: 503 })) as typeof fetch;
      try {
        const running = main(argv, ac.signal);
        await until(() => errLines.some((l) => l.includes(EXPECTED_PREFIX)), 5_000);
        ac.abort();
        expect(await running).toBe(0);
      } finally {
        process.stderr.write = prevErr;
        globalThis.fetch = prevFetch;
      }
      const matches = errLines.filter((l) => l.includes(EXPECTED_PREFIX));
      expect(matches).toHaveLength(1);
      expect(matches[0]).toContain(`${EXPECTED_PREFIX}${OLD_TILORI_URL}${EXPECTED_SUFFIX}`);
    }
    expect(readFileSync(configPath(), 'utf8')).toBe(rawBefore);
  });

  test('does not warn for tilori.ai, workspace, self-hosted, or other *.convex.site hosts', async () => {
    writeKey('wren', KEY);
    const nonOldUrls = [
      TILORI_URL,
      'https://ws-123.convex.site/mcp/tilori/v1',
      'https://other-deployment-904.convex.site/mcp/tilori/v1',
      'https://sub.healthy-clownfish-904.convex.site/mcp/tilori/v1',
      'https://tilori.example.test/mcp/tilori/v1',
    ];
    const prevFetch = globalThis.fetch;
    let netCalls = 0;
    globalThis.fetch = (async (_input: RequestInfo | URL) => {
      netCalls++;
      return new Response(null, { status: 503 });
    }) as typeof fetch;

    try {
      for (const u of nonOldUrls) {
        saveConfig({ url: u, market_url: NEW_M, default_agent: 'wren', agents: { wren: {} } });
        const rawBefore = readFileSync(configPath(), 'utf8');
        expect(oldTiloriWarning(loadConfig())).toBeNull();

        const stdoutChunks: string[] = [];
        const prevOut = process.stdout.write.bind(process.stdout);
        process.stdout.write = ((chunk: string | Uint8Array) => {
          stdoutChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
          return true;
        }) as typeof process.stdout.write;
        try {
          expect(await main(['policy', '--hook'])).toBe(0);
        } finally {
          process.stdout.write = prevOut;
        }
        expect(stdoutChunks.join('')).not.toContain(EXPECTED_PREFIX);
        expect(netCalls).toBe(0);
        expect(readFileSync(configPath(), 'utf8')).toBe(rawBefore);
      }

      // Check watch (runWakes) and router logs do not emit the warning for tilori.ai or another convex.site host.
      for (const u of [TILORI_URL, 'https://other-deployment-904.convex.site/mcp/tilori/v1']) {
        saveConfig({ url: u, market_url: NEW_M, default_agent: 'wren', agents: { wren: {} } });
        const acWatch = new AbortController();
        const wakeLogs: string[] = [];
        const p = runWakes({
          agent: 'wren',
          config: loadConfig(),
          product: 'tilori',
          signal: acWatch.signal,
          logger: (m) => wakeLogs.push(m),
          injector: { kind: 'test', deliver: async () => 'accepted' },
        });
        await until(() => wakeLogs.some((l) => l.includes('watching Tilori directly')), 5_000);
        acWatch.abort();
        await p;
        expect(wakeLogs.some((l) => l.includes(EXPECTED_PREFIX))).toBe(false);

        const acRouter = new AbortController();
        const errLines: string[] = [];
        const prevErr = process.stderr.write.bind(process.stderr);
        process.stderr.write = ((chunk: string | Uint8Array) => {
          errLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
          return true;
        }) as typeof process.stderr.write;
        try {
          const running = main(['router'], acRouter.signal);
          await until(() => errLines.some((l) => l.includes('router serving')), 5_000);
          acRouter.abort();
          expect(await running).toBe(0);
        } finally {
          process.stderr.write = prevErr;
        }
        expect(errLines.some((l) => l.includes(EXPECTED_PREFIX))).toBe(false);
      }
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
