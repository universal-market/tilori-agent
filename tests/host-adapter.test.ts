import './setup.ts';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { type TiloriConfig } from '../src/config.ts';
import { attachToRouter, serveRouter } from '../src/ipc.ts';
import { keyPath, writeKey } from '../src/keys.ts';
import { Router } from '../src/router.ts';
import type { DeliverResult, Injector, Wake } from '../src/types.ts';
import { directRouter, marketLane, orphanCheckStarted, runWakes } from '../src/watch.ts';
import { allowHome } from './allow-home.ts';
import { FakeTilori, until } from './fake-tilori.ts';
import { removeTempDirs, tempDir } from './temp.ts';

afterAll(removeTempDirs);

interface LocalServer {
  url: string;
  fake: FakeTilori;
  opens: number;
  tickets: Array<{ body: string | undefined }>;
  push: (actionRequired?: number) => void;
  close: () => void;
}

function startFakeServer(opts?: { expectedBearer?: () => string }): LocalServer {
  const fake = new FakeTilori();
  const sse = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const enc = new TextEncoder();
  let origin = '';
  let opens = 0;
  let seq = 0;
  const tickets: Array<{ body: string | undefined }> = [];

  const http = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    fetch: async (req) => {
      if (opts?.expectedBearer && new URL(req.url).pathname !== '/events' && req.headers.get('authorization') !== `Bearer ${opts.expectedBearer()}`) {
        return new Response('Unauthorized', { status: 401 });
      }
      const path = new URL(req.url).pathname;
      if (path.endsWith('/stream-ticket')) {
        const body = req.method === 'POST' ? await req.text() : undefined;
        tickets.push({ body });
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
    url: `${origin}/mcp/v1`,
    fake,
    get opens() {
      return opens;
    },
    tickets,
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

let home: string;
let prevSocket: string | undefined;
let prevHome: string | undefined;

beforeEach(() => {
  home = tempDir('ta-host-');
  chmodSync(home, 0o700);
  prevHome = process.env.TILORI_HOME;
  prevSocket = process.env.TILORI_SOCKET;
  process.env.TILORI_HOME = join(home, 'tilori');
  process.env.TILORI_SOCKET = join(home, 'run', 'router.sock');
  allowHome(process.env.TILORI_HOME);
  writeKey('wren', 'mcp_sk_test_value');
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.TILORI_HOME;
  else process.env.TILORI_HOME = prevHome;
  if (prevSocket === undefined) delete process.env.TILORI_SOCKET;
  else process.env.TILORI_SOCKET = prevSocket;
});

describe('host adapter API', () => {
  test('runWakes delivers to a custom injector in direct mode, retries busy, and acks only after accepted', async () => {
    const srv = startFakeServer();
    const ac = new AbortController();
    const wakes: Wake[] = [];
    let calls = 0;
    const injector: Injector = {
      kind: 'custom-host',
      async deliver(wake): Promise<DeliverResult> {
        calls++;
        if (calls === 1) return 'busy';
        wakes.push(wake);
        return 'accepted';
      },
    };
    const config = { url: srv.url, agents: { wren: {} } } as TiloriConfig;
    const logs: string[] = [];
    const running = runWakes({ agent: 'wren', config, injector, signal: ac.signal, logger: (m) => logs.push(m) });

    try {
      await until(() => srv.opens >= 1, 10_000);

      // Default exitWithParent is false, so orphanCheck is not installed.
      expect(orphanCheckStarted()).toBe(false);

      srv.push(1);
      await until(() => calls === 1, 10_000);
      expect(wakes).toHaveLength(0);

      await until(() => calls === 2 && wakes.length === 1, 10_000);
      expect(wakes).toHaveLength(1);
    } finally {
      ac.abort();
      await running;
      srv.close();
    }
  }, 30_000);

  test('legacy config keys (wakes_per_hour, wake_filter) are tolerated by runWakes without throwing', async () => {
    const srv = startFakeServer();
    const ac = new AbortController();
    const wakes: Wake[] = [];
    const logs: string[] = [];
    const injector: Injector = {
      kind: 'custom-host',
      async deliver(wake): Promise<DeliverResult> {
        wakes.push(wake);
        return 'accepted';
      },
    };
    const config = {
      url: srv.url,
      agents: {
        wren: {
          wakes_per_hour: 1,
          direct_wakes_per_hour: 0,
          pause_seconds: 0,
          post_wake_minutes: 0,
          wake_filter: { command: ['/does/not/exist'] },
        },
      },
    } as TiloriConfig;
    const running = runWakes({ agent: 'wren', config, injector, signal: ac.signal, logger: (m) => logs.push(m) });

    try {
      await until(() => srv.opens >= 1, 10_000);
      srv.push(1);
      await until(() => wakes.length === 1, 10_000);
      srv.push(2);
      await until(() => wakes.length === 2, 10_000);
    } finally {
      ac.abort();
      await running;
      srv.close();
    }
  }, 30_000);

  test('router uses injector.blockedSince when defined and treats throwing blockedSince as null', async () => {
    const since = Date.now() - 11 * 60_000;
    const fake = new FakeTilori();
    const logs: string[] = [];
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options(), stallMinutes: 10 }],
      logger: (m) => logs.push(m),
      retryMs: 10,
    });

    let throwBlocked = false;
    const wakes: Wake[] = [];
    router.register('wren', {
      kind: 'custom-host',
      deliver: async (w) => {
        wakes.push(w);
        return 'accepted';
      },
      blockedSince: () => {
        if (throwBlocked) throw new Error('secret-blocked-error');
        return since;
      },
    });

    const ac = new AbortController();
    const running = router.run(ac.signal);
    try {
      await until(() => fake.gateway.open === 1);
      fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
      await until(() => wakes.length === 1);
      expect(logs.filter((l) => l.includes('blocked on a prompt'))).toEqual([
        `[wren] blocked on a prompt since ${new Date(since).toISOString().slice(11, 16)} UTC, 1 wake pending`,
      ]);

      throwBlocked = true;
      fake.gateway.emitWake({ seq: 2, action_required: 1, new: 1, informational: 0 });
      await until(() => wakes.length === 2);
      expect(logs.filter((l) => l.includes('no longer blocked'))).toEqual(['[wren] no longer blocked on a prompt']);
      expect(logs.join('\n')).not.toContain('secret-blocked-error');
    } finally {
      ac.abort();
      await running;
    }
  });

  test('ipc preserves valid injector kinds in the attach log and normalizes invalid ones to remote', async () => {
    const fake = new FakeTilori();
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options() }],
      retryMs: 10,
    });
    const sock = join(home, 'ipc.sock');
    const logs: string[] = [];
    const server = await serveRouter(router, sock, (m) => logs.push(m));

    try {
      let reg1 = false;
      const a1 = attachToRouter('wren', { kind: 'codex-desktop', deliver: async () => 'accepted' }, sock, () => (reg1 = true));
      await until(() => reg1);

      let reg2 = false;
      const a2 = attachToRouter('wren', { kind: 'Bad Kind!', deliver: async () => 'accepted' }, sock, () => (reg2 = true));
      await until(() => reg2);

      expect(logs).toContain('[wren] codex-desktop injector attached');
      expect(logs).toContain('[wren] remote injector attached');
      a1.catch(() => {});
      a2.catch(() => {});
    } finally {
      server.close();
    }
  });

  test('credentials delivers wakes in direct mode without any key file in Tilori home', async () => {
    unlinkSync(keyPath('wren'));
    expect(existsSync(keyPath('wren'))).toBe(false);

    const srv = startFakeServer();
    const ac = new AbortController();
    const wakes: Wake[] = [];
    const injector: Injector = {
      kind: 'custom-host',
      async deliver(wake): Promise<DeliverResult> {
        wakes.push(wake);
        return 'accepted';
      },
    };
    const config = { agents: { wren: {} } } as TiloriConfig;
    const running = runWakes({
      agent: 'wren',
      config,
      injector,
      signal: ac.signal,
      credentials: {
        url: new URL(srv.url),
        readKey: () => 'mcp_sk_from_host_store',
        marketUrl: null,
      },
    });

    try {
      await until(() => srv.opens >= 1, 10_000);
      srv.push(1);
      await until(() => wakes.length === 1, 10_000);
      expect(existsSync(keyPath('wren'))).toBe(false);
    } finally {
      ac.abort();
      await running;
      srv.close();
    }
  }, 30_000);

  test('credentials.readKey is called again after a 401 to pick up a replaced key', async () => {
    let acceptedKey = 'mcp_sk_replaced_key';
    const srv = startFakeServer({ expectedBearer: () => acceptedKey });
    const ac = new AbortController();
    const wakes: Wake[] = [];
    let readCalls = 0;
    const injector: Injector = {
      kind: 'custom-host',
      async deliver(wake): Promise<DeliverResult> {
        wakes.push(wake);
        return 'accepted';
      },
    };
    const config = { agents: { wren: {} } } as TiloriConfig;
    const running = runWakes({
      agent: 'wren',
      config,
      injector,
      signal: ac.signal,
      credentials: {
        url: new URL(srv.url),
        readKey: () => {
          readCalls++;
          return readCalls === 1 ? 'mcp_sk_stale_key' : acceptedKey;
        },
        marketUrl: null,
      },
    });

    try {
      await until(() => srv.opens >= 1, 10_000);
      expect(readCalls).toBeGreaterThanOrEqual(2);
      srv.push(1);
      await until(() => wakes.length === 1, 10_000);
    } finally {
      ac.abort();
      await running;
      srv.close();
    }
  }, 30_000);

  test('credentials refuses non-localhost http URL before any request and without leaking the key', () => {
    let readCalled = false;
    const secret = 'mcp_sk_never_leak_this_key';
    let caught: unknown;
    try {
      directRouter({
        agent: 'wren',
        config: { agents: { wren: {} } } as TiloriConfig,
        credentials: {
          url: new URL('http://example.com/mcp/tilori/v1'),
          readKey: () => {
            readCalled = true;
            return secret;
          },
        },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/HTTPS/i);
    expect((caught as Error).message).not.toContain(secret);
    expect(readCalled).toBe(false);
  });

  test('credentials refuses non-localhost http marketUrl before reading the key', () => {
    let readCalled = false;
    const secret = 'mcp_sk_never_leak_this_key';
    let caught: unknown;
    try {
      directRouter({
        agent: 'wren',
        config: { agents: { wren: {} } } as TiloriConfig,
        credentials: {
          url: new URL('https://example.com/mcp/tilori/v1'),
          marketUrl: new URL('http://market.example.com/mcp/v1'),
          readKey: () => {
            readCalled = true;
            return secret;
          },
        },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/HTTPS/i);
    expect((caught as Error).message).not.toContain(secret);
    expect(readCalled).toBe(false);
  });

  test('credentials refuses marketUrl with embedded credentials before reading the key', () => {
    let readCalled = false;
    const secret = 'mcp_sk_never_leak_this_key';
    let caught: unknown;
    try {
      directRouter({
        agent: 'wren',
        config: { agents: { wren: {} } } as TiloriConfig,
        credentials: {
          url: new URL('https://example.com/mcp/tilori/v1'),
          marketUrl: new URL('https://user:pass@market.example.com/mcp/v1'),
          readKey: () => {
            readCalled = true;
            return secret;
          },
        },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('must not contain credentials');
    expect((caught as Error).message).not.toContain('pass');
    expect((caught as Error).message).not.toContain(secret);
    expect(readCalled).toBe(false);
  });

  test('credentials with marketUrl null disables the Market lane even if config.market_url is set', async () => {
    let marketRequests = 0;
    const marketHttp = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => {
        marketRequests++;
        return new Response('unexpected', { status: 500 });
      },
    });
    const srv = startFakeServer();
    const ac = new AbortController();
    const wakes: Wake[] = [];
    const config = {
      market_url: `http://127.0.0.1:${marketHttp.port}/mcp/v1`,
      agents: { wren: {} },
    } as TiloriConfig;

    expect(marketLane(config, 'wren', 'mcp_sk_test', () => 'mcp_sk_test', undefined, null)).toBeUndefined();

    const running = runWakes({
      agent: 'wren',
      config,
      injector: {
        kind: 'custom-host',
        async deliver(wake): Promise<DeliverResult> {
          wakes.push(wake);
          return 'accepted';
        },
      },
      signal: ac.signal,
      credentials: {
        url: new URL(srv.url),
        readKey: () => 'mcp_sk_test',
        marketUrl: null,
      },
    });

    try {
      await until(() => srv.opens >= 1, 10_000);
      srv.push(1);
      await until(() => wakes.length === 1, 10_000);
      expect(marketRequests).toBe(0);
      expect(JSON.parse(srv.tickets[0]!.body!)).toEqual({ lanes: ['tilori'], frames: 'wake' });
    } finally {
      ac.abort();
      await running;
      srv.close();
      marketHttp.stop(true);
    }
  }, 30_000);

  test('runWakes attached to a shared router returns within 1 s of abort when idle', async () => {
    const fake = new FakeTilori();
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options() }],
      retryMs: 10,
    });
    const sock = process.env.TILORI_SOCKET!;
    const server = await serveRouter(router, sock);
    const routerAc = new AbortController();
    const routerRunning = router.run(routerAc.signal);

    const hostAc = new AbortController();
    const logs: string[] = [];
    const running = runWakes({
      agent: 'wren',
      config: { agents: { wren: {} } } as TiloriConfig,
      injector: { kind: 'custom-host', deliver: async () => 'accepted' },
      signal: hostAc.signal,
      logger: (m) => logs.push(m),
    });

    try {
      await until(() => logs.some((l) => l.includes('attached to router for wren')), 10_000);
      const t0 = Date.now();
      hostAc.abort();
      await running;
      expect(Date.now() - t0).toBeLessThan(1_000);
      expect(logs.some((l) => l.includes('reconnecting'))).toBe(false);
    } finally {
      routerAc.abort();
      server.close();
      await routerRunning;
    }
  }, 15_000);

  test('runWakes attached to a shared router finishes an in-flight accepted delivery on abort without redelivery', async () => {
    const fake = new FakeTilori();
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options() }],
      retryMs: 10,
    });
    const sock = process.env.TILORI_SOCKET!;
    const server = await serveRouter(router, sock);
    const routerAc = new AbortController();
    const routerRunning = router.run(routerAc.signal);

    const hostAc = new AbortController();
    const wakes: Wake[] = [];
    const logs: string[] = [];
    const running = runWakes({
      agent: 'wren',
      config: { agents: { wren: {} } } as TiloriConfig,
      injector: {
        kind: 'custom-host',
        async deliver(wake): Promise<DeliverResult> {
          wakes.push(wake);
          hostAc.abort();
          await new Promise((r) => setTimeout(r, 20));
          return 'accepted';
        },
      },
      signal: hostAc.signal,
      logger: (m) => logs.push(m),
    });

    try {
      await until(() => fake.gateway.open === 1 && logs.some((l) => l.includes('attached to router for wren')), 10_000);
      fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
      await running;
      expect(wakes).toHaveLength(1);
    } finally {
      routerAc.abort();
      server.close();
      await routerRunning;
    }
  }, 15_000);
});
