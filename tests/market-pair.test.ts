import './setup.ts';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  MARKET_ENDPOINT_PAIR,
  configPath,
  coordinationPolicy,
  headersAllowText,
  headersForEndpoint,
  loadConfig,
  policyText,
  releasedEndpoint,
  sameMarketEndpoint,
  saveConfig,
  sessionIdentityLines,
  trustServerState,
  type TiloriConfig,
} from '../src/config.ts';
import { runConnect } from '../src/connect.ts';
import { PLUGIN_ID } from '../src/hosts/claude/plugin-io.ts';
import { keyPath, writeKey } from '../src/keys.ts';
import { resetMarketMoveForTests } from '../src/market-move.ts';
import { setPluginIO, type PluginValues } from '../src/plugin-sync.ts';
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
    expect([...Object.values(MARKET_ENDPOINT_PAIR)].sort() as string[]).toEqual([OLD_M, NEW_M].sort());
    expect(sameMarketEndpoint(new URL(OLD_M), new URL(NEW_M))).toBe(true);
    expect(sameMarketEndpoint(new URL(NEW_M), new URL(OLD_M))).toBe(true);
  });

  test('config on old address releases key for new one, and the reverse', () => {
    writeKey('wren', KEY);

    const oldCfg: TiloriConfig = { url: TILORI_URL, market_url: OLD_M, default_agent: 'wren' };
    expect(releasedEndpoint(oldCfg, OLD_M)).toBe('market');
    expect(releasedEndpoint(oldCfg, NEW_M)).toBe('market');
    expect(headersForEndpoint(oldCfg, NEW_M, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });
    expect(headersForEndpoint(oldCfg, OLD_M, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });

    const newCfg: TiloriConfig = { url: TILORI_URL, market_url: NEW_M, default_agent: 'wren' };
    expect(releasedEndpoint(newCfg, NEW_M)).toBe('market');
    expect(releasedEndpoint(newCfg, OLD_M)).toBe('market');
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
    for (const [stored, asked] of [
      [OLD_M, NEW_M],
      [NEW_M, OLD_M],
    ] as const) {
      const cfg: TiloriConfig = {
        default_agent: 'wren',
        products: {
          tilori: { url: TILORI_URL, key: 'separate' },
          market: { url: stored, key: 'separate' },
        },
      };
      expect(releasedEndpoint(cfg, asked)).toBe('market');
      expect(headersForEndpoint(cfg, asked, 'wren', 'market')).toEqual({ Authorization: `Bearer ${KEY_TWO}` });
      expect(() => headersForEndpoint(cfg, asked, 'wren', 'tilori')).toThrow(/Refusing/);
      expect(headersAllowText(cfg, ['wren'])).toBe('default wren\n');
    }
  });

  test('existing normaliser cases still pass for both members (upper case, :443, trailing slash, ?agent=)', () => {
    writeKey('wren', KEY);

    // Non-pair Market endpoint continues to accept normalised forms including ?agent=.
    const genericCfg: TiloriConfig = {
      url: TILORI_URL,
      market_url: 'https://market.example/mcp/v1',
      default_agent: 'wren',
    };
    for (const ok of [
      'https://MARKET.example:443/mcp/v1/',
      'https://market.example/mcp/v1?agent=wren',
      'HTTPS://MARKET.EXAMPLE:443/mcp/v1/?agent=wren',
    ]) {
      expect(releasedEndpoint(genericCfg, ok)).toBe('market');
      expect(headersForEndpoint(genericCfg, ok, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });
    }

    // Both members of MARKET_ENDPOINT_PAIR accept all normaliser cases on both the stored and paired side.
    const oldVariants = [
      OLD_M,
      'https://HEALTHY-CLOWNFISH-904.CONVEX.SITE:443/mcp/v1/',
      `${OLD_M}/`,
      `${OLD_M}?agent=wren`,
      'HTTPS://HEALTHY-CLOWNFISH-904.CONVEX.SITE:443/mcp/v1/?agent=wren',
    ];
    const newVariants = [
      NEW_M,
      'https://UNIVERSALMARKET.AI:443/mcp/v1/',
      `${NEW_M}/`,
      `${NEW_M}?agent=wren`,
      'HTTPS://UNIVERSALMARKET.AI:443/mcp/v1/?agent=wren',
    ];

    for (const stored of [OLD_M, 'HTTPS://HEALTHY-CLOWNFISH-904.CONVEX.SITE:443/mcp/v1/']) {
      const cfg: TiloriConfig = { url: TILORI_URL, market_url: stored, default_agent: 'wren' };
      for (const asked of [...oldVariants, ...newVariants]) {
        expect([stored, asked, releasedEndpoint(cfg, asked)]).toEqual([stored, asked, 'market']);
        expect(headersForEndpoint(cfg, asked, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });
      }
    }
    for (const stored of [NEW_M, 'HTTPS://UNIVERSALMARKET.AI:443/mcp/v1/']) {
      const cfg: TiloriConfig = { url: TILORI_URL, market_url: stored, default_agent: 'wren' };
      for (const asked of [...oldVariants, ...newVariants]) {
        expect([stored, asked, releasedEndpoint(cfg, asked)]).toEqual([stored, asked, 'market']);
        expect(headersForEndpoint(cfg, asked, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });
      }
    }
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
        'https://universalmarket.ai/mcp/v1.evil',
        'https://universalmarket.ai/mcp/v1/../x',
        // trailing segment
        'https://universalmarket.ai/mcp/v1/extra',
        'https://healthy-clownfish-904.convex.site/mcp/v1/extra',
        // userinfo
        'https://user:pw@universalmarket.ai/mcp/v1',
        'https://user@universalmarket.ai/mcp/v1',
        'https://user:pw@healthy-clownfish-904.convex.site/mcp/v1',
        'https://user@healthy-clownfish-904.convex.site/mcp/v1',
        // non-default port
        'https://universalmarket.ai:8443/mcp/v1',
        'https://healthy-clownfish-904.convex.site:8443/mcp/v1',
        // upper-case path, percent-encoded path, trailing-dot host, punycode lookalike
        'https://universalmarket.ai/MCP/v1',
        'https://healthy-clownfish-904.convex.site/MCP/v1',
        'https://universalmarket.ai/mcp/%761',
        'https://healthy-clownfish-904.convex.site/mcp/%761',
        'https://universalmarket.ai./mcp/v1',
        'https://healthy-clownfish-904.convex.site./mcp/v1',
        'https://xn--universalmarket-5fb.ai/mcp/v1',
        'https://xn--healthy-clownfish-904-5fb.convex.site/mcp/v1',
        // lookalike hosts and subdomains
        'https://universalmarket.ai.example.com/mcp/v1',
        'https://xuniversalmarket.ai/mcp/v1',
        'https://sub.universalmarket.ai/mcp/v1',
        'https://healthy-clownfish-904.convex.site.example.com/mcp/v1',
        'https://xhealthy-clownfish-904.convex.site/mcp/v1',
        'https://sub.healthy-clownfish-904.convex.site/mcp/v1',
      ];
      for (const bad of nearMisses) {
        expect([stored, bad, releasedEndpoint(cfg, bad)]).toEqual([stored, bad, null]);
        expect(() => headersForEndpoint(cfg, bad, 'wren')).toThrow(/Refusing/);
      }
    }
  });

  test('query strings and fragments on the requested URL are released like the configured endpoint', () => {
    writeKey('wren', KEY);
    const genericCfg: TiloriConfig = {
      url: TILORI_URL,
      market_url: 'https://market.example/mcp/v1',
      default_agent: 'wren',
    };
    for (const url of [
      'https://market.example/mcp/v1?foo=bar',
      'https://market.example/mcp/v1#frag',
      'https://market.example/mcp/v1?foo=bar#frag',
    ]) {
      expect(releasedEndpoint(genericCfg, url)).toBe('market');
      expect(headersForEndpoint(genericCfg, url, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });
    }

    for (const stored of [OLD_M, NEW_M]) {
      const cfg: TiloriConfig = { url: TILORI_URL, market_url: stored, default_agent: 'wren' };
      for (const base of [OLD_M, NEW_M]) {
        for (const suffix of ['?foo=bar', '#frag', '?foo=bar#frag']) {
          const asked = `${base}${suffix}`;
          expect(releasedEndpoint(cfg, asked)).toBe('market');
          expect(headersForEndpoint(cfg, asked, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });
        }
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

  test('optionLines, sessionIdentityLines, trust_server check, and runConnect apply the pair rule', async () => {
    const oldCfg: TiloriConfig = { url: TILORI_URL, market_url: OLD_M, default_agent: 'wren' };
    expect(sessionIdentityLines(oldCfg, 'wren', { CLAUDE_PLUGIN_OPTION_MARKET_URL: NEW_M })).toEqual([]);
    expect(
      sessionIdentityLines(oldCfg, 'wren', {
        CLAUDE_PLUGIN_OPTION_MARKET_URL: 'https://other-market.example/mcp/v1',
      }).join('\n'),
    ).toContain('Universal Market tools are off');
    const idOk = sessionIdentityLines(oldCfg, 'wren', { TILORI_MARKET_URL: NEW_M });
    expect(idOk).toHaveLength(1);
    expect(idOk[0]).not.toContain('not this home');

    const newCfg: TiloriConfig = { url: TILORI_URL, market_url: NEW_M, default_agent: 'wren' };
    expect(sessionIdentityLines(newCfg, 'wren', { CLAUDE_PLUGIN_OPTION_MARKET_URL: OLD_M })).toEqual([]);

    // trust_server pinned to old Market origin still applies when Market is on new address (and reverse).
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

    // Top-level market_url without products block also applies trust_server(config, 'market') across the pair.
    const topOldTrustNew: TiloriConfig = {
      url: TILORI_URL,
      market_url: OLD_M,
      trust_server: { origin: NEW_M_ORIGIN },
    };
    expect(trustServerState(topOldTrustNew, 'market').on).toBe(true);

    const selfHostedTrustNew: TiloriConfig = {
      default_agent: 'wren',
      trust_server: { origin: NEW_M_ORIGIN },
      products: { market: { url: 'https://market.example.test/mcp/v1', key: 'separate' } },
    };
    expect(trustServerState(selfHostedTrustNew, 'market').on).toBe(false);

    // trustServerState for tilori stays off across the two pair origins (pair is Market only).
    for (const [tiloriOrigin, trustOrigin] of [
      [OLD_M_ORIGIN, NEW_M_ORIGIN],
      [NEW_M_ORIGIN, OLD_M_ORIGIN],
    ] as const) {
      const prodTilori: TiloriConfig = {
        default_agent: 'wren',
        trust_server: { origin: trustOrigin },
        products: { tilori: { url: `${tiloriOrigin}/mcp/tilori/v1`, key: 'separate' } },
      };
      expect(trustServerState(prodTilori, 'tilori').on).toBe(false);
      expect(trustServerState(prodTilori).on).toBe(false);

      const topTilori: TiloriConfig = {
        url: `${tiloriOrigin}/mcp/tilori/v1`,
        trust_server: { origin: trustOrigin },
      };
      expect(trustServerState(topTilori, 'tilori').on).toBe(false);
      expect(trustServerState(topTilori).on).toBe(false);
    }

    // runConnect treats the paired Market address as the same deployment (no --replace needed)
    // and keeps the stored OLD address in config.json and plugin values.
    writeKey('wren', KEY);
    saveConfig(oldCfg);
    const seen: Array<{ url: string; auth: string | null; method: string; tool?: string }> = [];
    const connectLines: string[] = [];
    const connectPluginCalls: PluginValues[] = [];
    const code = await runConnect({
      url: TILORI_URL,
      marketUrl: NEW_M,
      key: KEY,
      fetch: mcpOkFetch(seen),
      configurePlugin: async (v) => {
        connectPluginCalls.push(v);
        return null;
      },
      out: (l) => connectLines.push(l),
    });
    expect(code).toBe(0);
    expect(connectLines[0]).toContain('Connected @alice.wren');
    expect(loadConfig().market_url).toBe(OLD_M);
    expect(connectPluginCalls).toEqual([{ tilori_url: TILORI_URL, market_url: OLD_M }]);

    // Same check with no --market-url when the plugin option names the other pair member.
    const noFlagLines: string[] = [];
    const noFlagPluginCalls: PluginValues[] = [];
    const noFlagCode = await runConnect({
      url: TILORI_URL,
      key: KEY,
      fetch: mcpOkFetch(seen),
      readPluginConfig: async () => ({ market_url: NEW_M, market_default: OLD_M }),
      configurePlugin: async (v) => {
        noFlagPluginCalls.push(v);
        return null;
      },
      out: (l) => noFlagLines.push(l),
    });
    expect(noFlagCode).toBe(0);
    expect(noFlagLines[0]).toContain('Connected @alice.wren');
    expect(loadConfig().market_url).toBe(OLD_M);
    expect(noFlagPluginCalls).toEqual([{ tilori_url: TILORI_URL, market_url: OLD_M }]);

    // A non-paired Market address is still refused without --replace.
    const refusedLines: string[] = [];
    const refusedCode = await runConnect({
      url: TILORI_URL,
      marketUrl: 'https://other-market.example/mcp/v1',
      key: KEY,
      fetch: mcpOkFetch(seen),
      out: (l) => refusedLines.push(l),
    });
    expect(refusedCode).toBe(1);
    expect(refusedLines[0]).toContain('--replace');
  });
});

describe('old-address home end to end and fresh setup on new address', () => {
  test('old-address home keeps working for headers CLI, config, watch/router start, setup re-run, and refresh with config.json byte-for-byte unchanged', async () => {
    const fake = new FakeTilori();
    let completeCalls = 0;
    let srvOrigin = '';
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req): Promise<Response> {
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
    srvOrigin = `http://127.0.0.1:${srv.port}`;

    try {
      writeKey('wren', KEY);
      saveConfig({
        url: `${srvOrigin}/mcp/tilori/v1`,
        market_url: OLD_M,
        default_agent: 'wren',
        agents: { wren: {} },
      });
      const rawBefore = readFileSync(configPath(), 'utf8');

      // 1. headers CLI releases key for BOTH old and new Market addresses (and normalised forms).
      for (const srvUrl of [OLD_M, NEW_M, 'https://UNIVERSALMARKET.AI:443/mcp/v1/?agent=wren']) {
        const h = await runCli(['headers', '--server-url', srvUrl], {
          home: root,
          env: { TILORI_HOME: homeDir },
        });
        expect(h.code).toBe(0);
        expect(JSON.parse(h.stdout)).toEqual({ Authorization: `Bearer ${KEY}` });
      }

      // 2. config show keeps working on old-address home.
      const cShow = await runCli(['config', 'show'], { home: root, env: { TILORI_HOME: homeDir } });
      expect(cShow.code).toBe(0);
      expect(cShow.stdout).toContain('stall_minutes');

      // 3. watch (runWakes) starts on old-address home: if the NEW_M probe fails, it leaves config on OLD_M and delivers wakes from OLD_M.
      const ac = new AbortController();
      const seenUrls: string[] = [];
      const probeTargets: string[] = [];
      const wakes: string[] = [];
      const prevFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        seenUrls.push(url);
        if (url.startsWith(`${OLD_M}/stream-ticket`)) {
          return new Response('not found', { status: 404 });
        }
        if (url === OLD_M) {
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
          logger: () => {},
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
      expect(seenUrls.some((u) => u.startsWith(OLD_M))).toBe(true);
      expect(seenUrls.some((u) => u.startsWith(NEW_M))).toBe(false);

      // Router carries a Market lane cleanly when constructed from old-address config.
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

      // 4. setup re-run for the existing agent reuses it cleanly.
      const setupLines: string[] = [];
      expect(
        await runSetup({
          handle: 'wren',
          origin: srvOrigin,
          noBrowser: true,
          out: (l) => setupLines.push(l),
          log: () => {},
        }),
      ).toBe(0);
      expect(setupLines.join('\n')).toContain('wren');

      // 5. key refresh on old-address home.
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

      // config.json is byte-for-byte unchanged after all of the above.
      expect(readFileSync(configPath(), 'utf8')).toBe(rawBefore);

      // config set and setting up a second agent still work and keep OLD_M.
      const cSet = await runCli(['config', 'set', 'stall_minutes=20'], { home: root, env: { TILORI_HOME: homeDir } });
      expect(cSet.code).toBe(0);
      expect(loadConfig().agents?.wren?.stall_minutes).toBe(20);
      expect(loadConfig().market_url).toBe(OLD_M);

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
    } finally {
      srv.stop(true);
    }
  }, 30_000);

  test('fresh setup whose server answers with the new Market address works', async () => {
    const fake = new FakeTilori();
    setPluginIO({
      read: async (id) => (id === PLUGIN_ID ? { tilori_default: TILORI_URL, market_default: OLD_M } : null),
      configure: async () => null,
    });

    let srvOrigin = '';
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req): Promise<Response> {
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
    srvOrigin = `http://127.0.0.1:${srv.port}`;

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
      // Plugin option sync runs only in the default home; setup.test.ts covers it.
      expect(headersForEndpoint(cfg, NEW_M, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });
      expect(headersForEndpoint(cfg, OLD_M, 'wren')).toEqual({ Authorization: `Bearer ${KEY}` });
      expect(sessionIdentityLines(cfg, 'wren', { CLAUDE_PLUGIN_OPTION_MARKET_URL: NEW_M })).toEqual([]);
      expect(sessionIdentityLines(cfg, 'wren', { CLAUDE_PLUGIN_OPTION_MARKET_URL: OLD_M })).toEqual([]);
    } finally {
      srv.stop(true);
    }
  }, 30_000);
});
