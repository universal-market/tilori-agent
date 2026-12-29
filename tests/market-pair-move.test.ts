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
import { maybeMoveMarketUrl, resetMarketMoveForTests } from '../src/market-move.ts';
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
const NEW_M_ORIGIN = 'https://universalmarket.ai';
const TILORI_URL = 'https://tilori.ai/mcp/tilori/v1';
const TILORI_ORIGIN = 'https://tilori.ai';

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

  test('pinned trust_server: moves old Market pin with it, leaves Tilori pin untouched', async () => {
    writeKey('wren', KEY);
    const setAt = '2026-11-28T00:00:00.000Z';

    // Pinned to old Market origin (top-level market_url): moves to NEW_M_ORIGIN.
    saveConfig({
      url: TILORI_URL,
      market_url: OLD_M,
      default_agent: 'wren',
      trust_server: { origin: OLD_M_ORIGIN, set_at: setAt },
    });
    const r1 = await maybeMoveMarketUrl({ fetch: mcpOkFetch([]), once: { attempted: false } });
    expect(r1.moved).toBe(true);
    const after1 = loadConfig();
    expect(after1.market_url).toBe(NEW_M);
    expect(after1.trust_server).toEqual({ origin: NEW_M_ORIGIN, set_at: setAt });
    expect(trustServerState(after1, 'market').on).toBe(true);
    expect(trustServerState(after1, 'tilori').on).toBe(false);

    // Pinned to old Market origin (products.market.url): moves to NEW_M_ORIGIN.
    writeKey('wren', KEY, 'tilori');
    writeKey('wren', KEY_TWO, 'market');
    saveConfig({
      default_agent: 'wren',
      trust_server: { origin: OLD_M_ORIGIN, set_at: setAt },
      products: {
        tilori: { url: TILORI_URL, key: 'separate' },
        market: { url: OLD_M, key: 'separate' },
      },
    });
    const r2 = await maybeMoveMarketUrl({ fetch: mcpOkFetch([]), once: { attempted: false } });
    expect(r2.moved).toBe(true);
    const after2 = loadConfig();
    expect(after2.products?.market?.url).toBe(NEW_M);
    expect(after2.trust_server).toEqual({ origin: NEW_M_ORIGIN, set_at: setAt });
    expect(trustServerState(after2, 'market').on).toBe(true);

    // Pinned to Tilori origin: trust_server does not move.
    saveConfig({
      url: TILORI_URL,
      market_url: OLD_M,
      default_agent: 'wren',
      trust_server: { origin: TILORI_ORIGIN, set_at: setAt },
    });
    const r3 = await maybeMoveMarketUrl({ fetch: mcpOkFetch([]), once: { attempted: false } });
    expect(r3.moved).toBe(true);
    const after3 = loadConfig();
    expect(after3.market_url).toBe(NEW_M);
    expect(after3.trust_server).toEqual({ origin: TILORI_ORIGIN, set_at: setAt });
    expect(trustServerState(after3, 'tilori').on).toBe(true);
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
      expect(loadConfig().trust_server).toEqual({ origin: NEW_M_ORIGIN });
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
});
