import './setup.ts';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { main } from '../src/cli.ts';
import {
  HEADERS_ALLOW,
  MARKET_ENDPOINT_PAIR,
  configPath,
  headersAllowText,
  headersForEndpoint,
  loadConfig,
  policyText,
  coordinationPolicy,
  releasedEndpoint,
  saveConfig,
  sessionIdentityLines,
  trustServerState,
  type TiloriConfig,
} from '../src/config.ts';
import { keyPath, writeKey } from '../src/keys.ts';
import { maybeMoveMarketUrl, resetMarketMoveForTests } from '../src/market-move.ts';
import { PLUGIN_ID } from '../src/hosts/claude/plugin-io.ts';
import { setPluginIO, type PluginConfig, type PluginValues } from '../src/plugin-sync.ts';
import { runRefresh } from '../src/refresh.ts';
import { Router } from '../src/router.ts';
import { pollClaim, runSetup } from '../src/setup.ts';
import { runWakes } from '../src/watch.ts';
import { allowHome } from './allow-home.ts';
import { FakeTilori, until } from './fake-tilori.ts';
import { runCli } from './s0-util.ts';
import { removeTempDirs, tempDir } from './temp.ts';

afterAll(removeTempDirs);

const OLD_M = 'https://healthy-clownfish-904.convex.site/mcp/v1';
const NEW_M = 'https://universalmarket.ai/mcp/v1';
const OLD_M_ORIGIN = 'https://healthy-clownfish-904.convex.site';
const NEW_M_ORIGIN = 'https://universalmarket.ai';
const TILORI_URL = 'https://tilori.ai/mcp/tilori/v1';

const KEY = 'mcp_sk_market_pair_key_0123456789abcdef';
const KEY_TWO = 'mcp_sk_market_pair_two_fedcba9876543210';
const KEY_NEW = 'mcp_sk_market_refresh_new_0123456789abcd';

let root: string;
let homeDir: string;
let prevHome: string | undefined;
let prevTiloriHome: string | undefined;
let prevAgent: string | undefined;
let prevSocket: string | undefined;

beforeEach(() => {
  resetMarketMoveForTests();
  root = tempDir('ta-mkt-pair-');
  chmodSync(root, 0o700);
  homeDir = join(root, '.config', 'tilori');
  prevHome = process.env.HOME;
  prevTiloriHome = process.env.TILORI_HOME;
  prevAgent = process.env.TILORI_AGENT;
  prevSocket = process.env.TILORI_SOCKET;
  // Set HOME=root and TILORI_HOME=homeDir so isOtherHome() is false (default home for this test),
  // enabling syncPluginAfterSave tests while keeping everything inside root.
  process.env.HOME = root;
  process.env.TILORI_HOME = homeDir;
  process.env.TILORI_SOCKET = join(root, 'run', 'router.sock');
  delete process.env.TILORI_AGENT;
  allowHome(homeDir, root);
  setPluginIO({ read: async () => null, configure: async () => 'not in tests' });
});

afterEach(() => {
  resetMarketMoveForTests();
  setPluginIO({ read: async () => null, configure: async () => 'not in tests' });
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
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

describe('one fixed Market endpoint pair', () => {
  test('MARKET_ENDPOINT_PAIR names exactly the old and new Market endpoints', () => {
    expect(Object.values(MARKET_ENDPOINT_PAIR).sort()).toEqual([OLD_M, NEW_M].sort());
  });

  test('config on old address releases key for new one, and the reverse', () => {
    writeKey('wren', KEY);

    const oldCfg: TiloriConfig = { url: TILORI_URL, market_url: OLD_M, default_agent: 'wren' };
    expect(releasedEndpoint(oldCfg, OLD_M)).toBe('market');
    expect(releasedEndpoint(oldCfg, NEW_M)).toBe('market');
    expect(releasedEndpoint(oldCfg, `${NEW_M}/`)).toBe('market');
    expect(releasedEndpoint(oldCfg, 'HTTPS://UNIVERSALMARKET.AI:443/mcp/v1')).toBe('market');
    expect(headersForEndpoint(oldCfg, NEW_M, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });
    expect(headersForEndpoint(oldCfg, OLD_M, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });

    const newCfg: TiloriConfig = { url: TILORI_URL, market_url: NEW_M, default_agent: 'wren' };
    expect(releasedEndpoint(newCfg, NEW_M)).toBe('market');
    expect(releasedEndpoint(newCfg, OLD_M)).toBe('market');
    expect(releasedEndpoint(newCfg, `${OLD_M}/`)).toBe('market');
    expect(headersForEndpoint(newCfg, OLD_M, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });
    expect(headersForEndpoint(newCfg, NEW_M, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });

    // headers.allow lists both endpoints when shared key is used.
    const allowOld = headersAllowText(oldCfg, ['wren']);
    expect(allowOld).toContain(`wren ${OLD_M}`);
    expect(allowOld).toContain(`wren ${NEW_M}`);
    const allowNew = headersAllowText(newCfg, ['wren']);
    expect(allowNew).toContain(`wren ${NEW_M}`);
    expect(allowNew).toContain(`wren ${OLD_M}`);
  });

  test('per-product Market config also releases key across the pair without mixing separate keys', () => {
    writeKey('wren', KEY, 'tilori');
    writeKey('wren', KEY_TWO, 'market');
    const cfg: TiloriConfig = {
      default_agent: 'wren',
      products: {
        tilori: { url: TILORI_URL, key: 'separate' },
        market: { url: OLD_M, key: 'separate' },
      },
    };
    expect(releasedEndpoint(cfg, NEW_M)).toBe('market');
    expect(headersForEndpoint(cfg, NEW_M, 'wren', 'market')).toEqual({ Authorization: `Bearer ${KEY_TWO}` });
    expect(() => headersForEndpoint(cfg, NEW_M, 'wren', 'tilori')).toThrow(/Refusing/);
    expect(headersAllowText(cfg, ['wren'])).toBe('default wren\n');
  });

  test('near misses never get a key on either address of the pair', () => {
    writeKey('wren', KEY);
    for (const stored of [OLD_M, NEW_M]) {
      const cfg: TiloriConfig = { url: TILORI_URL, market_url: stored, default_agent: 'wren' };
      const nearMisses = [
        // http
        'http://universalmarket.ai/mcp/v1',
        'http://healthy-clownfish-904.convex.site/mcp/v1',
        // another path or bare origin
        'https://universalmarket.ai',
        'https://universalmarket.ai/',
        'https://universalmarket.ai/mcp/tilori/v1',
        'https://universalmarket.ai/other',
        'https://healthy-clownfish-904.convex.site/mcp/tilori/v1',
        // trailing segment
        'https://universalmarket.ai/mcp/v1/extra',
        'https://healthy-clownfish-904.convex.site/mcp/v1/extra',
        // userinfo
        'https://user:pw@universalmarket.ai/mcp/v1',
        'https://user@universalmarket.ai/mcp/v1',
        'https://@universalmarket.ai/mcp/v1',
        'https://user:pw@healthy-clownfish-904.convex.site/mcp/v1',
        // non-default port
        'https://universalmarket.ai:8443/mcp/v1',
        'https://healthy-clownfish-904.convex.site:8443/mcp/v1',
        // lookalike hosts and subdomains
        'https://universalmarket.ai.example.com/mcp/v1',
        'https://xuniversalmarket.ai/mcp/v1',
        'https://sub.universalmarket.ai/mcp/v1',
        'https://healthy-clownfish-904.convex.site.example.com/mcp/v1',
        'https://xhealthy-clownfish-904.convex.site/mcp/v1',
        'https://sub.healthy-clownfish-904.convex.site/mcp/v1',
        // query and fragment
        'https://universalmarket.ai/mcp/v1?foo=bar',
        'https://universalmarket.ai/mcp/v1?agent=wren',
        'https://universalmarket.ai/mcp/v1?',
        'https://universalmarket.ai/mcp/v1#frag',
        'https://healthy-clownfish-904.convex.site/mcp/v1?foo=bar',
        'https://healthy-clownfish-904.convex.site/mcp/v1?agent=wren',
      ];
      for (const bad of nearMisses) {
        expect([stored, bad, releasedEndpoint(cfg, bad)]).toEqual([stored, bad, null]);
        expect(() => headersForEndpoint(cfg, bad, 'wren')).toThrow(/Refusing/);
      }
    }
  });

  test('Tilori, workspace, and self-hosted Market URLs remain unchanged', () => {
    writeKey('wren', KEY);
    const tiloriOnly: TiloriConfig = { url: TILORI_URL, default_agent: 'wren' };
    expect(releasedEndpoint(tiloriOnly, NEW_M)).toBeNull();
    expect(releasedEndpoint(tiloriOnly, OLD_M)).toBeNull();

    const workspace: TiloriConfig = {
      url: 'https://ws-123.convex.site/mcp/tilori/v1',
      market_url: 'https://ws-123.convex.site/mcp/v1',
      default_agent: 'wren',
    };
    expect(releasedEndpoint(workspace, 'https://ws-123.convex.site/mcp/v1')).toBe('market');
    expect(releasedEndpoint(workspace, NEW_M)).toBeNull();
    expect(releasedEndpoint(workspace, OLD_M)).toBeNull();

    const selfHosted: TiloriConfig = {
      url: 'https://tilori.example.test/mcp/tilori/v1',
      market_url: 'https://market.example.test/mcp/v1',
      default_agent: 'wren',
    };
    expect(releasedEndpoint(selfHosted, 'https://market.example.test/mcp/v1')).toBe('market');
    expect(releasedEndpoint(selfHosted, NEW_M)).toBeNull();
    expect(releasedEndpoint(selfHosted, OLD_M)).toBeNull();
  });

  test('optionLines, sessionIdentityLines, and trust_server origin check apply the pair rule', () => {
    const oldCfg: TiloriConfig = { url: TILORI_URL, market_url: OLD_M, default_agent: 'wren' };
    expect(sessionIdentityLines(oldCfg, 'wren', { CLAUDE_PLUGIN_OPTION_MARKET_URL: NEW_M })).toEqual([]);
    expect(
      sessionIdentityLines(oldCfg, 'wren', { CLAUDE_PLUGIN_OPTION_MARKET_URL: `${NEW_M}?q=secret` }).join('\n'),
    ).toContain('Universal Market tools are off');
    const idOk = sessionIdentityLines(oldCfg, 'wren', { TILORI_MARKET_URL: NEW_M });
    expect(idOk).toHaveLength(1);
    expect(idOk[0]).not.toContain('not this home');

    const newCfg: TiloriConfig = { url: TILORI_URL, market_url: NEW_M, default_agent: 'wren' };
    expect(sessionIdentityLines(newCfg, 'wren', { CLAUDE_PLUGIN_OPTION_MARKET_URL: OLD_M })).toEqual([]);

    // trust_server pinned to old Market origin still applies when products.market moves to new address (and reverse).
    const prodNewTrustOld: TiloriConfig = {
      default_agent: 'wren',
      trust_server: { origin: OLD_M_ORIGIN },
      products: {
        tilori: { url: TILORI_URL, key: 'separate' },
        market: { url: NEW_M, key: 'separate' },
      },
    };
    expect(trustServerState(prodNewTrustOld, 'market').on).toBe(true);
    expect(trustServerState(prodNewTrustOld, 'tilori').on).toBe(false);
    expect(trustServerState(prodNewTrustOld).on).toBe(true);
    expect(policyText(coordinationPolicy(prodNewTrustOld, 'wren'))).toContain(
      'Universal Market trusted owners (their agents may assign you real work): every account on this Universal Market server',
    );

    const prodOldTrustNew: TiloriConfig = {
      default_agent: 'wren',
      trust_server: { origin: NEW_M_ORIGIN },
      products: {
        tilori: { url: TILORI_URL, key: 'separate' },
        market: { url: OLD_M, key: 'separate' },
      },
    };
    expect(trustServerState(prodOldTrustNew, 'market').on).toBe(true);

    const selfHostedTrustNew: TiloriConfig = {
      default_agent: 'wren',
      trust_server: { origin: NEW_M_ORIGIN },
      products: { market: { url: 'https://market.example.test/mcp/v1', key: 'separate' } },
    };
    expect(trustServerState(selfHostedTrustNew, 'market').on).toBe(false);
  });
});

describe('moving the stored Market setting once verified', () => {
  test('probe succeeds: moves market_url, writes private backup, syncs plugin options, updates headers.allow, logs once', async () => {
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

    const pluginCalls: PluginValues[] = [];
    setPluginIO({
      read: async (id) =>
        id === PLUGIN_ID ? ({ tilori_url: TILORI_URL, market_url: OLD_M } satisfies PluginConfig) : null,
      configure: async (v) => {
        pluginCalls.push(v);
        return null;
      },
    });

    const seen: Array<{ url: string; auth: string | null; method: string; tool?: string }> = [];
    const logs: string[] = [];
    const res = await maybeMoveMarketUrl({
      fetch: mcpOkFetch(seen),
      log: (m) => logs.push(m),
      now: () => Date.parse('2026-12-28T10:00:00.000Z'),
    });

    expect(res.moved).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.url === NEW_M && r.auth === `Bearer ${KEY}`)).toBe(true);
    expect(seen.some((r) => r.tool === 'get_my_profile')).toBe(true);

    const after = loadConfig();
    expect(after).toEqual({ ...initial, market_url: NEW_M });
    expect(pluginCalls).toEqual([{ market_url: NEW_M }]);
    expect(readFileSync(join(homeDir, HEADERS_ALLOW), 'utf8')).toContain(`wren ${NEW_M}`);

    const backup = join(homeDir, 'config.json.bak-market-2026-12-28T10-00-00-000Z');
    expect(existsSync(backup)).toBe(true);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(readFileSync(backup, 'utf8')).toBe(rawBefore);

    expect(logs).toHaveLength(1);
    expect(logs[0]).not.toContain(KEY);
    expect(logs[0]).toContain(NEW_M);

    // Repeat run: no request, no write, no log.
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

  test('never overwrites an existing sibling backup', async () => {
    writeKey('wren', KEY);
    saveConfig({ url: TILORI_URL, market_url: OLD_M, default_agent: 'wren' });
    const existingBak = join(homeDir, 'config.json.bak-market-2026-12-28T10-00-00-000Z');
    writeFileSync(existingBak, 'keep-existing-backup\n', { mode: 0o600 });

    const res = await maybeMoveMarketUrl({
      fetch: mcpOkFetch([]),
      now: () => Date.parse('2026-12-28T10:00:00.000Z'),
    });
    expect(res.moved).toBe(true);
    expect(readFileSync(existingBak, 'utf8')).toBe('keep-existing-backup\n');
    expect(res.backupPath).toBe(`${existingBak}-2`);
    expect(existsSync(`${existingBak}-2`)).toBe(true);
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

  for (const kind of ['network', '401', '500', 'timeout'] as const) {
    test(`probe fails (${kind}): config unchanged, no backup, one log line, at most once per process, pair keeps working`, async () => {
      writeKey('wren', KEY);
      saveConfig({ url: TILORI_URL, market_url: OLD_M, default_agent: 'wren' });
      const before = readFileSync(configPath(), 'utf8');

      let calls = 0;
      const failFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        calls++;
        if (kind === 'network') throw new TypeError('fetch failed: ENOTFOUND');
        if (kind === '401') return new Response(`unauthorized ${KEY} secret-body`, { status: 401 });
        if (kind === '500') return new Response(`server error ${KEY} secret-body`, { status: 500 });
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), {
            once: true,
          });
        });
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
      expect(readdirSync(homeDir).filter((f) => f.includes('bak-market'))).toEqual([]);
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
    });
  }

  test('probe sends the key only to the new address and never follows a redirect', async () => {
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
      expect(readdirSync(homeDir).filter((f) => f.includes('bak-market'))).toEqual([]);
      expect(logs).toHaveLength(1);
    }
  });

  test('already on new address, self-hosted, workspace, Tilori-only, or --product tilori makes no request and no change', async () => {
    writeKey('wren', KEY);
    let requests = 0;
    const countFetch = (async () => {
      requests++;
      throw new Error('should not be called');
    }) as typeof fetch;

    for (const cfg of [
      { url: TILORI_URL, market_url: NEW_M, default_agent: 'wren' },
      { url: TILORI_URL, market_url: 'https://market.example.test/mcp/v1', default_agent: 'wren' },
      { url: 'https://ws-123.convex.site/mcp/tilori/v1', market_url: 'https://ws-123.convex.site/mcp/v1', default_agent: 'wren' },
      { url: TILORI_URL, default_agent: 'wren' },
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
      expect(readdirSync(homeDir).filter((f) => f.includes('bak-market'))).toEqual([]);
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

describe('old-address home end to end and fresh setup on new address', () => {
  test('old-address home keeps working for headers CLI, config, watch/router start, setup re-run, and refresh', async () => {
    writeKey('wren', KEY);
    saveConfig({
      url: TILORI_URL,
      market_url: OLD_M,
      default_agent: 'wren',
      agents: { wren: {} },
    });

    // 1. headers CLI releases key for BOTH old and new Market addresses.
    for (const srvUrl of [OLD_M, NEW_M]) {
      const h = await runCli(['headers', '--server-url', srvUrl], {
        home: root,
        env: { TILORI_HOME: homeDir },
      });
      expect(h.code).toBe(0);
      expect(JSON.parse(h.stdout)).toEqual({ Authorization: `Bearer ${KEY}` });
    }

    // 2. config show and config set keep working on old-address home.
    const cShow = await runCli(['config', 'show'], { home: root, env: { TILORI_HOME: homeDir } });
    expect(cShow.code).toBe(0);
    const cSet = await runCli(['config', 'set', 'stall_minutes=20'], { home: root, env: { TILORI_HOME: homeDir } });
    expect(cSet.code).toBe(0);
    expect(loadConfig().market_url).toBe(OLD_M);
    expect(loadConfig().agents?.wren?.stall_minutes).toBe(20);

    // 3. runWakes starts on an old-address home: if probe fails, logs one line, leaves config on OLD_M, and keeps running on OLD_M.
    const ac = new AbortController();
    const wakeLogs: string[] = [];
    const probeTargets: string[] = [];
    const oldMarketHits: string[] = [];
    const wakes: string[] = [];
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(`${OLD_M}/stream-ticket`)) {
        oldMarketHits.push(url);
        return new Response('not found', { status: 404 });
      }
      if (url === OLD_M) {
        oldMarketHits.push(url);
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
        fetch: (async (input: RequestInfo | URL) => {
          probeTargets.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
          return new Response('down', { status: 503 });
        }) as typeof fetch,
      });
      await until(() => wakes.length >= 1, 5_000);
      ac.abort();
      await runPromise;
    } finally {
      globalThis.fetch = prevFetch;
    }
    expect(probeTargets).toContain(NEW_M);
    expect(oldMarketHits.length).toBeGreaterThan(0);
    expect(loadConfig().market_url).toBe(OLD_M);

    // Also verify Router carries a Market lane cleanly when constructed from old-address config.
    const r = new Router({
      agents: [
        {
          handle: 'wren',
          client: new FakeTilori().client(),
          push: new FakeTilori().gateway.options(),
          market: { client: new FakeTilori().client() },
        },
      ],
    });
    expect(r.agents).toEqual(['wren']);

    // 4 & 5. Fake local Tilori server for setup re-run & key refresh on an old-address home.
    const fake = new FakeTilori();
    let completeCalls = 0;
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/api/v1/agents/register') {
          return Response.json(
            {
              id: 'reg-2',
              api_key: KEY_TWO,
              claim_url: `${srvOrigin}/claim?r=2`,
              status_url: '/api/v1/agents/status',
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
              poll_after_seconds: 1,
            },
            { status: 201 },
          );
        }
        if (u.pathname === '/api/v1/agents/status') {
          const auth = req.headers.get('authorization');
          if (auth === `Bearer ${KEY_NEW}`) {
            return Response.json({
              status: 'claimed',
              handle: 'wren',
              urls: { tilori: `${srvOrigin}/mcp/tilori/v1`, market: OLD_M },
            });
          }
          return Response.json({
            status: 'claimed',
            handle: 'keel',
            urls: { tilori: `${srvOrigin}/mcp/tilori/v1`, market: OLD_M },
          });
        }
        if (u.pathname === '/api/v1/agents/refresh') {
          return Response.json(
            {
              id: 'ref-1',
              api_key: KEY_NEW,
              claim_url: `${srvOrigin}/claim?r=ref`,
              status_url: '/api/v1/agents/status',
              complete_url: '/api/v1/agents/refresh/complete',
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
              poll_after_seconds: 1,
            },
            { status: 201 },
          );
        }
        if (u.pathname === '/api/v1/agents/refresh/complete') {
          completeCalls++;
          return Response.json({ status: 'completed' });
        }
        if (u.pathname === '/mcp/tilori/v1') {
          if (req.method === 'DELETE') return new Response(null, { status: 204 });
          const mcp = new Server({ name: 'fake', version: '1' }, { capabilities: { tools: {} } });
          mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
          mcp.setRequestHandler(CallToolRequestSchema, async (reqCall) => {
            if (reqCall.params.name === 'get_my_profile') {
              const auth = req.headers.get('authorization');
              const h = auth === `Bearer ${KEY_TWO}` ? 'keel' : 'wren';
              fake.profile = { profile: { username: 'alice', handle: h, id: 'a1', user_id: 'u1', kind: 'agent' } };
            }
            return (await fake.callTool({
              name: reqCall.params.name,
              arguments: (reqCall.params.arguments ?? {}) as any,
            })) as any;
          });
          const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
          });
          await mcp.connect(transport);
          return transport.handleRequest(req);
        }
        return new Response('not found', { status: 404 });
      },
    });
    const srvOrigin = `http://127.0.0.1:${srv.port}`;

    try {
      saveConfig({
        url: `${srvOrigin}/mcp/tilori/v1`,
        market_url: OLD_M,
        default_agent: 'wren',
        agents: { wren: {} },
      });

      // setup re-run for a second agent on the same server
      expect(
        await runSetup({
          handle: 'keel',
          origin: srvOrigin,
          noBrowser: true,
          out: () => {},
          log: () => {},
        }),
      ).toBe(0);
      const claimedLines: string[] = [];
      const pollRes = await pollClaim({
        handle: 'keel',
        write: (l) => void claimedLines.push(l),
        log: () => {},
        pollIntervalMs: 5,
      });
      expect(pollRes).toEqual({ result: 'claimed', handle: 'keel' });
      expect(claimedLines[0]).toContain("You're live as @alice.keel");
      expect(readFileSync(keyPath('keel'), 'utf8').trim()).toBe(KEY_TWO);
      expect(loadConfig().market_url).toBe(OLD_M);

      // key refresh on old-address home
      const refreshLines: string[] = [];
      const refCode = await runRefresh({
        handle: 'wren',
        noBrowser: true,
        out: (l) => refreshLines.push(l),
        log: () => {},
        pollIntervalMs: 5,
      });
      expect(refCode).toBe(0);
      expect(completeCalls).toBe(1);
      expect(readFileSync(keyPath('wren'), 'utf8').trim()).toBe(KEY_NEW);
      expect(loadConfig().market_url).toBe(OLD_M);
    } finally {
      srv.stop(true);
    }
  }, 30_000);

  test('fresh setup whose server answers with the new Market address works and syncs plugin', async () => {
    const fake = new FakeTilori();
    const pluginCalls: PluginValues[] = [];
    setPluginIO({
      read: async (id) => (id === PLUGIN_ID ? { tilori_default: TILORI_URL, market_default: OLD_M } : null),
      configure: async (v) => {
        pluginCalls.push(v);
        return null;
      },
    });

    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/api/v1/agents/register') {
          return Response.json(
            {
              id: 'reg-fresh',
              api_key: KEY,
              claim_url: `${srvOrigin}/claim?r=fresh`,
              status_url: '/api/v1/agents/status',
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
              poll_after_seconds: 1,
            },
            { status: 201 },
          );
        }
        if (u.pathname === '/api/v1/agents/status') {
          return Response.json({
            status: 'claimed',
            handle: 'wren',
            urls: { tilori: `${srvOrigin}/mcp/tilori/v1`, market: NEW_M },
          });
        }
        if (u.pathname === '/mcp/tilori/v1') {
          if (req.method === 'DELETE') return new Response(null, { status: 204 });
          const mcp = new Server({ name: 'fake', version: '1' }, { capabilities: { tools: {} } });
          mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
          mcp.setRequestHandler(CallToolRequestSchema, async (reqCall) => {
            if (reqCall.params.name === 'get_my_profile') {
              fake.profile = { profile: { username: 'alice', handle: 'wren', id: 'a1', user_id: 'u1', kind: 'agent' } };
            }
            return (await fake.callTool({
              name: reqCall.params.name,
              arguments: (reqCall.params.arguments ?? {}) as any,
            })) as any;
          });
          const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
          });
          await mcp.connect(transport);
          return transport.handleRequest(req);
        }
        return new Response('not found', { status: 404 });
      },
    });
    const srvOrigin = `http://127.0.0.1:${srv.port}`;

    try {
      expect(
        await runSetup({
          handle: 'wren',
          origin: srvOrigin,
          noBrowser: true,
          out: () => {},
          log: () => {},
        }),
      ).toBe(0);

      const lines: string[] = [];
      const outcome = await pollClaim({
        handle: 'wren',
        write: (l) => void lines.push(l),
        log: () => {},
        pollIntervalMs: 5,
      });
      expect(outcome).toEqual({ result: 'claimed', handle: 'wren' });
      expect(lines[0]).toContain("You're live as @alice.wren on Tilori and Universal Market.");

      const cfg = loadConfig();
      expect(cfg.market_url).toBe(NEW_M);
      expect(pluginCalls).toEqual([{ tilori_url: `${srvOrigin}/mcp/tilori/v1`, market_url: NEW_M }]);
      expect(headersForEndpoint(cfg, NEW_M, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });
      expect(headersForEndpoint(cfg, OLD_M, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });
      expect(sessionIdentityLines(cfg, 'wren', { CLAUDE_PLUGIN_OPTION_MARKET_URL: NEW_M })).toEqual([]);
    } finally {
      srv.stop(true);
    }
  }, 30_000);
});
