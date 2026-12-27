import './setup.ts';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  activityDir,
  readLastEventSignal,
  readPushSignal,
  watchSignal,
} from '../src/activity.ts';
import { saveConfig, type TiloriConfig } from '../src/config.ts';
import { serveRouter, socketPath } from '../src/ipc.ts';
import { writeKey } from '../src/keys.ts';
import { Router } from '../src/router.ts';
import type { DeliverResult, Injector, Wake } from '../src/types.ts';
import { wakeText } from '../src/wake.ts';
import { directRouter, parseWatchProduct, resolveWatchProduct, runWakes } from '../src/watch.ts';
import { allowHome } from './allow-home.ts';
import { FakeTilori, until } from './fake-tilori.ts';
import { runCli } from './s0-util.ts';
import { removeTempDirs, tempDir } from './temp.ts';

afterAll(removeTempDirs);

interface FakeProductServer {
  mcpUrl: string;
  fake: FakeTilori;
  requests: string[];
  tickets: Array<{ url: string; body: string | undefined; auth: string | null }>;
  opens: number;
  push: (actionRequired?: number) => void;
  close: () => void;
}

function startProductServer(opts: { mcpPath: string; mintStatus?: number; mintBody?: unknown }): FakeProductServer {
  const fake = new FakeTilori();
  const sse = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const enc = new TextEncoder();
  let origin = '';
  let opens = 0;
  let seq = 0;
  const requests: string[] = [];
  const tickets: Array<{ url: string; body: string | undefined; auth: string | null }> = [];

  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      requests.push(`${req.method} ${path}`);
      if (path.endsWith('/stream-ticket')) {
        const body = req.method === 'POST' ? await req.text() : undefined;
        tickets.push({ url: req.url, body, auth: req.headers.get('authorization') });
        if (opts.mintStatus && opts.mintStatus >= 400) {
          return opts.mintBody !== undefined
            ? Response.json(opts.mintBody, { status: opts.mintStatus })
            : new Response('not found', { status: opts.mintStatus });
        }
        return Response.json({
          ticket: 'tst_' + 'A'.repeat(42) + 'g',
          events_url: `${origin}/events`,
          expires_at: Date.now() + 60_000,
        });
      }
      if (path === '/events') {
        opens++;
        let ctl!: ReadableStreamDefaultController<Uint8Array>;
        const body = new ReadableStream<Uint8Array>({
          start: (c) => {
            ctl = c;
            c.enqueue(enc.encode(': ok\n\n'));
          },
          cancel: () => void sse.delete(ctl),
        });
        sse.add(ctl);
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      if (req.method === 'DELETE') return new Response(null, { status: 204 });
      const mcp = new Server({ name: 'fake', version: '1' }, { capabilities: { tools: {} } });
      mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
      mcp.setRequestHandler(CallToolRequestSchema, async (r) =>
        (await fake.callTool({ name: r.params.name, arguments: (r.params.arguments ?? {}) as any })) as any,
      );
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await mcp.connect(transport);
      return transport.handleRequest(req);
    },
  });
  origin = `http://127.0.0.1:${http.port}`;

  return {
    mcpUrl: `${origin}${opts.mcpPath}`,
    fake,
    requests,
    tickets,
    get opens() {
      return opens;
    },
    push: (actionRequired = 1) => {
      seq++;
      const signal = { type: 'wake', seq, action_required: actionRequired, new: actionRequired, informational: 0 };
      const id = `wake:${signal.seq}:${signal.action_required}:${signal.new}:${signal.informational}:0`;
      const chunk = enc.encode(`id: ${id}\nevent: wake\ndata: ${JSON.stringify(signal)}\n\n`);
      for (const c of sse) {
        try {
          c.enqueue(chunk);
        } catch {
          sse.delete(c);
        }
      }
    },
    close: () => http.stop(true),
  };
}

let root: string;
let homeDir: string;
let prevHome: string | undefined;
let prevSocket: string | undefined;
let prevProduct: string | undefined;

beforeEach(() => {
  root = tempDir('ta-prod-');
  chmodSync(root, 0o700);
  homeDir = join(root, 'tilori');
  prevHome = process.env.TILORI_HOME;
  prevSocket = process.env.TILORI_SOCKET;
  prevProduct = process.env.TILORI_WATCH_PRODUCT;
  process.env.TILORI_HOME = homeDir;
  process.env.TILORI_SOCKET = join(root, 'run', 'router.sock');
  delete process.env.TILORI_WATCH_PRODUCT;
  allowHome(homeDir);
  writeKey('wren', 'mcp_sk_test_value');
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.TILORI_HOME;
  else process.env.TILORI_HOME = prevHome;
  if (prevSocket === undefined) delete process.env.TILORI_SOCKET;
  else process.env.TILORI_SOCKET = prevSocket;
  if (prevProduct === undefined) delete process.env.TILORI_WATCH_PRODUCT;
  else process.env.TILORI_WATCH_PRODUCT = prevProduct;
});

describe('product selection parsing', () => {
  test('accepts tilori or market and rejects unknown values; flag wins over env', () => {
    expect(parseWatchProduct(undefined)).toBeUndefined();
    expect(parseWatchProduct('tilori')).toBe('tilori');
    expect(parseWatchProduct('market')).toBe('market');
    expect(() => parseWatchProduct('')).toThrow(/tilori.*market/);
    expect(() => parseWatchProduct('both')).toThrow(/tilori.*market/);

    expect(resolveWatchProduct(undefined, {})).toBeUndefined();
    expect(resolveWatchProduct(undefined, { TILORI_WATCH_PRODUCT: '' })).toBeUndefined();
    expect(resolveWatchProduct(undefined, { TILORI_WATCH_PRODUCT: 'market' })).toBe('market');
    expect(resolveWatchProduct('tilori', { TILORI_WATCH_PRODUCT: 'market' })).toBe('tilori');
    expect(() => resolveWatchProduct(undefined, { TILORI_WATCH_PRODUCT: 'bogus' })).toThrow(/TILORI_WATCH_PRODUCT/);
    expect(() => resolveWatchProduct('bogus', { TILORI_WATCH_PRODUCT: 'tilori' })).toThrow(/--product/);
  });
});

describe('per-product watchers', () => {
  test('tilori-only watcher leases only tilori lane, never calls Market, and formats Tilori wake text', async () => {
    const tiloriSrv = startProductServer({ mcpPath: '/mcp/tilori/v1' });
    const marketSrv = startProductServer({ mcpPath: '/mcp/v1' });
    const ac = new AbortController();
    const wakes: Wake[] = [];
    const config = { url: tiloriSrv.mcpUrl, market_url: marketSrv.mcpUrl, agents: { wren: {} } } as TiloriConfig;
    const running = runWakes({
      agent: 'wren',
      config,
      product: 'tilori',
      injector: {
        kind: 'test',
        deliver: async (w) => {
          wakes.push(w);
          return 'accepted';
        },
      },
      signal: ac.signal,
    });

    try {
      await until(() => tiloriSrv.opens >= 1, 10_000);
      expect(JSON.parse(tiloriSrv.tickets[0]!.body!)).toEqual({ lanes: ['tilori'], frames: 'wake' });
      tiloriSrv.push(2);
      await until(() => wakes.length === 1, 10_000);
      expect(wakeText(wakes[0]!)).toBe('Tilori: 2 items need you. Call check_notifications on Tilori.');
      expect(marketSrv.requests).toEqual([]);
    } finally {
      ac.abort();
      await running;
      tiloriSrv.close();
      marketSrv.close();
    }
  }, 30_000);

  test('market-only watcher requests stream-ticket at Market URL with lanes:["market"], falls back to Market poll-only on 404, logs one line, and never calls Tilori URL', async () => {
    const tiloriSrv = startProductServer({ mcpPath: '/mcp/tilori/v1' });
    const marketSrv = startProductServer({ mcpPath: '/mcp/v1', mintStatus: 404 });
    marketSrv.fake.notifications = { action_required: [{ source: 'market', kind: 'task', id: 't1' }] };
    const ac = new AbortController();
    const wakes: Wake[] = [];
    const logs: string[] = [];
    const config = { url: tiloriSrv.mcpUrl, market_url: marketSrv.mcpUrl, agents: { wren: {} } } as TiloriConfig;
    const running = runWakes({
      agent: 'wren',
      config,
      product: 'market',
      injector: {
        kind: 'test',
        deliver: async (w) => {
          wakes.push(w);
          return 'accepted';
        },
      },
      signal: ac.signal,
      logger: (m) => logs.push(m),
    });

    try {
      await until(() => wakes.length === 1, 10_000);
      expect(marketSrv.tickets).toHaveLength(1);
      expect(marketSrv.tickets[0]!.url).toBe(`${marketSrv.mcpUrl}/stream-ticket`);
      expect(marketSrv.tickets[0]!.auth).toBe('Bearer mcp_sk_test_value');
      expect(JSON.parse(marketSrv.tickets[0]!.body!)).toEqual({ lanes: ['market'], frames: 'wake' });
      expect(marketSrv.fake.calls).toContain('check_notifications');
      expect(wakeText(wakes[0]!)).toBe('Universal Market: 1 item needs you. Call check_notifications on Universal Market.');
      expect(logs.filter((l) => l.includes('HTTP 404'))).toHaveLength(1);
      expect(tiloriSrv.requests).toEqual([]);
    } finally {
      ac.abort();
      await running;
      tiloriSrv.close();
      marketSrv.close();
    }
  }, 30_000);

  test('market-only watcher fails clearly before reading keys when Market is not configured', async () => {
    const tiloriSrv = startProductServer({ mcpPath: '/mcp/tilori/v1' });
    const config = { url: tiloriSrv.mcpUrl, agents: { wren: {} } } as TiloriConfig;
    try {
      expect(() => directRouter({ agent: 'wren', config, product: 'market' })).toThrow(/market_url/);
      await expect(
        runWakes({
          agent: 'wren',
          config,
          product: 'market',
          injector: { kind: 'test', deliver: async () => 'accepted' },
        }),
      ).rejects.toThrow(/market_url/);

      // CLI subprocess check: exits non-zero with a clear message and never calls Tilori URL.
      const cliHome = tempDir('ta-cli-mkt-');
      chmodSync(cliHome, 0o700);
      const dir = join(cliHome, '.config', 'tilori');
      mkdirSync(join(dir, 'agents'), { recursive: true, mode: 0o700 });
      for (const p of [join(cliHome, '.config'), dir, join(dir, 'agents')]) chmodSync(p, 0o700);
      writeFileSync(join(dir, 'agents', 'wren.key'), 'mcp_sk_test_value\n', { mode: 0o600 });
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ url: tiloriSrv.mcpUrl, default_agent: 'wren' }) + '\n', {
        mode: 0o600,
      });

      const byFlag = await runCli(['watch', '--notify-lines', '--product', 'market'], { home: cliHome });
      expect(byFlag.code).toBe(1);
      expect(byFlag.stderr).toContain('market_url');

      const byEnv = await runCli(['watch', '--notify-lines'], {
        home: cliHome,
        env: { TILORI_WATCH_PRODUCT: 'market' },
      });
      expect(byEnv.code).toBe(1);
      expect(byEnv.stderr).toContain('market_url');

      expect(tiloriSrv.requests).toEqual([]);
    } finally {
      tiloriSrv.close();
    }
  }, 30_000);

  test('two watchers (tilori + market) for the same agent in one TILORI_HOME run concurrently without socket or signal collisions', async () => {
    const tiloriSrv = startProductServer({ mcpPath: '/mcp/tilori/v1' });
    const marketSrv = startProductServer({ mcpPath: '/mcp/v1' });
    const config = { url: tiloriSrv.mcpUrl, market_url: marketSrv.mcpUrl, agents: { wren: {} } } as TiloriConfig;

    // Two per-product routers can even listen on IPC simultaneously in the same TILORI_HOME.
    const rTilori = new Router({
      agents: [{ handle: 'wren', client: new FakeTilori().client(), push: new FakeTilori().gateway.options(), product: 'tilori' }],
    });
    const rMarket = new Router({
      agents: [{ handle: 'wren', client: new FakeTilori().client(), push: new FakeTilori().gateway.options(), product: 'market' }],
    });
    const sTilori = await serveRouter(rTilori, socketPath('tilori'));
    const sMarket = await serveRouter(rMarket, socketPath('market'));
    expect(existsSync(socketPath('tilori'))).toBe(true);
    expect(existsSync(socketPath('market'))).toBe(true);
    await new Promise<void>((r) => sTilori.close(() => r()));
    await new Promise<void>((r) => sMarket.close(() => r()));

    const tiloriAc = new AbortController();
    const marketAc = new AbortController();
    const tiloriWakes: Wake[] = [];
    const marketWakes: Wake[] = [];

    const runT = runWakes({
      agent: 'wren',
      config,
      product: 'tilori',
      injector: {
        kind: 'test-tilori',
        deliver: async (w) => {
          tiloriWakes.push(w);
          return 'accepted';
        },
      },
      signal: tiloriAc.signal,
    });
    const runM = runWakes({
      agent: 'wren',
      config,
      product: 'market',
      injector: {
        kind: 'test-market',
        deliver: async (w) => {
          marketWakes.push(w);
          return 'accepted';
        },
      },
      signal: marketAc.signal,
    });

    try {
      await until(() => tiloriSrv.opens >= 1 && marketSrv.opens >= 1, 10_000);
      expect(JSON.parse(tiloriSrv.tickets[0]!.body!)).toEqual({ lanes: ['tilori'], frames: 'wake' });
      expect(JSON.parse(marketSrv.tickets[0]!.body!)).toEqual({ lanes: ['market'], frames: 'wake' });

      tiloriSrv.push(1);
      marketSrv.push(3);
      await until(() => tiloriWakes.length === 1 && marketWakes.length === 1, 10_000);

      expect(wakeText(tiloriWakes[0]!)).toBe('Tilori: 1 item needs you. Call check_notifications on Tilori.');
      expect(wakeText(marketWakes[0]!)).toBe('Universal Market: 3 items need you. Call check_notifications on Universal Market.');

      const dir = activityDir();
      expect(readPushSignal('wren', dir, 'tilori')?.state).toBe('live');
      expect(readPushSignal('wren', dir, 'market')?.state).toBe('live');
      expect(readPushSignal('wren', dir)).toBeNull();
      expect(readLastEventSignal('wren', dir, 'tilori')?.id).toBe('wake:1:1:1:0:0');
      expect(readLastEventSignal('wren', dir, 'market')?.id).toBe('wake:1:3:3:0:0');
      expect(readLastEventSignal('wren', dir)).toBeNull();
      expect(watchSignal('wren', dir, false, 'tilori').woke).not.toBeNull();
      expect(watchSignal('wren', dir, false, 'market').woke).not.toBeNull();
      expect(watchSignal('wren', dir).woke).toBeNull();
      expect(readFileSync(join(dir, 'last-event-wren.tilori'), 'utf8')).toContain('wake:1:1:1:0:0');
      expect(readFileSync(join(dir, 'last-event-wren.market'), 'utf8')).toContain('wake:1:3:3:0:0');
    } finally {
      tiloriAc.abort();
      marketAc.abort();
      await Promise.all([runT, runM]);
      tiloriSrv.close();
      marketSrv.close();
    }
  }, 30_000);

  test('watch --notify-lines --product market picks products.market.agent when its key exists', async () => {
    const marketSrv = startProductServer({ mcpPath: '/mcp/v1' });
    const wrenMarketKey = 'mcp_sk_wren_market_0123456789abcdef';
    const mktAgentKey = 'mcp_sk_mkt_agent_0123456789abcdef';
    writeKey('wren', wrenMarketKey, 'market');
    writeKey('mkt-agent', mktAgentKey, 'market');
    saveConfig({
      url: 'https://tilori.example/mcp/tilori/v1',
      default_agent: 'wren',
      products: {
        market: { url: marketSrv.mcpUrl, key: 'separate', agent: 'mkt-agent' },
      },
    });
    allowHome(homeDir, root);
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      HOME: root,
      TILORI_HOME: homeDir,
      TILORI_SOCKET: join(root, 'run', 'router.sock'),
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0',
    };
    delete env.TILORI_AGENT;
    const cliPath = join(import.meta.dir, '../src/cli.ts');
    const p = Bun.spawn([process.execPath, cliPath, 'watch', '--notify-lines', '--product', 'market'], {
      env,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const err = { text: '' };
    void (async () => {
      const r = (p.stderr as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        err.text += new TextDecoder().decode(value);
      }
    })();
    try {
      await until(() => err.text.includes('watching Universal Market directly for ') && marketSrv.tickets.length >= 1, 10_000);
      expect(err.text).toContain('watching Universal Market directly for mkt-agent');
      expect(err.text).not.toContain('watching Universal Market directly for wren');
      expect(marketSrv.tickets[0]!.auth).toBe(`Bearer ${mktAgentKey}`);
      expect(err.text).not.toContain(mktAgentKey);
      expect(err.text).not.toContain(wrenMarketKey);
    } finally {
      p.kill();
      await p.exited;
      marketSrv.close();
    }
  }, 30_000);
});
