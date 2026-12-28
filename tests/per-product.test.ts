import './setup.ts';
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { main } from '../src/cli.ts';
import { TiloriAgentClient } from '../src/client.ts';
import {
  HEADERS_ALLOW,
  configPath,
  coordinationPolicy,
  credentialFor,
  headersAllowText,
  headersForEndpoint,
  loadConfig,
  policyText,
  productPolicy,
  releasedEndpoint,
  resolveAgent,
  saveConfig,
  sessionIdentityLines,
  sharedOrigin,
  trustServerState,
  validateProducts,
  type TiloriConfig,
} from '../src/config.ts';
import { signalFile, touchSignal, writePushSignal } from '../src/activity.ts';
import { serveRouter, socketPath } from '../src/ipc.ts';
import { keyPath, writeKey } from '../src/keys.ts';
import { PushStream } from '../src/push.ts';
import { Router } from '../src/router.ts';
import { request as setupRequest } from '../src/setup.ts';
import { upload } from '../src/upload.ts';
import { directRouter } from '../src/watch.ts';
import { allowHome } from './allow-home.ts';
import { FakeTilori, until } from './fake-tilori.ts';
import { runCli } from './s0-util.ts';
import { removeTempDirs, tempDir } from './temp.ts';

afterAll(removeTempDirs);

const TILORI_KEY = 'mcp_sk_tilori_product_key_0123456789abcdef';
const MARKET_KEY = 'mcp_sk_market_product_key_fedcba9876543210';
const SHARED_KEY = 'mcp_sk_shared_product_key_1122334455667788';

const ORIGIN_A = 'https://tilori-a.example';
const ORIGIN_B = 'https://market-b.example';
const URL_A = `${ORIGIN_A}/mcp/tilori/v1`;
const URL_B = `${ORIGIN_B}/mcp/v1`;

let root: string;
let homeDir: string;
let prevHome: string | undefined;
let prevAgent: string | undefined;
let prevTiloriUrl: string | undefined;
let prevSocket: string | undefined;

beforeEach(() => {
  root = tempDir('ta-per-prod-');
  chmodSync(root, 0o700);
  homeDir = join(root, 'tilori');
  allowHome(homeDir, root);
  prevHome = process.env.TILORI_HOME;
  prevAgent = process.env.TILORI_AGENT;
  prevTiloriUrl = process.env.TILORI_URL;
  prevSocket = process.env.TILORI_SOCKET;
  process.env.TILORI_HOME = homeDir;
  process.env.TILORI_SOCKET = join(root, 'run', 'router.sock');
  delete process.env.TILORI_AGENT;
  delete process.env.TILORI_URL;
  allowHome(homeDir);
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.TILORI_HOME;
  else process.env.TILORI_HOME = prevHome;
  if (prevAgent === undefined) delete process.env.TILORI_AGENT;
  else process.env.TILORI_AGENT = prevAgent;
  if (prevTiloriUrl === undefined) delete process.env.TILORI_URL;
  else process.env.TILORI_URL = prevTiloriUrl;
  if (prevSocket === undefined) delete process.env.TILORI_SOCKET;
  else process.env.TILORI_SOCKET = prevSocket;
});

function mcpJsonFetch(seen: Array<{ url: string; auth: string | null; method: string }>) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    seen.push({ url, auth: headers.get('authorization'), method: (init?.method ?? 'GET').toUpperCase() });
    let id: unknown = 1;
    let method = '';
    try {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      if (body?.id !== undefined) id = body.id;
      method = String(body?.method ?? '');
    } catch {
      // Ignore parse errors in mock.
    }
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result =
      method === 'initialize'
        ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } }
        : method === 'tools/call'
          ? { structuredContent: { subscriptions: [], action_required: [] }, content: [{ type: 'text', text: '{"subscriptions":[],"action_required":[]}' }] }
          : { tools: [] };
    return Response.json({ jsonrpc: '2.0', id, result });
  }) as typeof fetch;
}

describe('config validation for products', () => {
  test('accepts absent or empty products and rejects invalid shapes/keys/urls', () => {
    expect(() => validateProducts({})).not.toThrow();
    expect(() => validateProducts({ products: {} })).not.toThrow();
    expect(() => validateProducts({ products: { tilori: {}, market: {} } })).not.toThrow();

    expect(() => validateProducts({ products: [] as unknown as TiloriConfig['products'] })).toThrow(/must be an object/);
    expect(() => validateProducts({ products: { other: {} } as unknown as TiloriConfig['products'] })).toThrow(/Unknown product/);
    expect(() => validateProducts({ products: { tilori: { extra: 1 } } as unknown as TiloriConfig['products'] })).toThrow(/Unknown key "extra"/);
    expect(() => validateProducts({ products: { market: { url: 'http://market.example/mcp/v1' } } })).toThrow(/HTTPS/);
    expect(() => validateProducts({ products: { market: { url: 'https://market.example/wrong-path' } } })).toThrow(/\/mcp\/v1/);
    expect(() => validateProducts({ url: 'https://same.example/mcp/tilori/v1', products: { market: { url: 'https://same.example/mcp/tilori/v1' } } })).toThrow(/\/mcp\/v1/);
    expect(() => validateProducts({ url: 'https://same.example/mcp/v1', products: { market: { url: 'https://same.example/mcp/v1' } } })).toThrow(/Tilori address/);
    expect(() => validateProducts({ products: { tilori: { key: 'shared' as 'separate' } } })).toThrow(/must be "separate"/);
    expect(() => validateProducts({ products: { market: { agent: 'bad handle!' } } })).toThrow(/handle/);
    expect(() => validateProducts({ products: { tilori: { trusted_owners: 'alice' as unknown as string[] } } })).toThrow(/array/);
  });

  test('sharedOrigin prefers top-level url, then market_url, then non-separate product url', () => {
    expect(sharedOrigin({})).toBeNull();
    expect(sharedOrigin({ url: URL_A, market_url: URL_B })).toBe(ORIGIN_A);
    expect(sharedOrigin({ market_url: URL_B })).toBe(ORIGIN_B);
    expect(sharedOrigin({ products: { tilori: { url: URL_A } } })).toBe(ORIGIN_A);
    expect(sharedOrigin({ products: { tilori: { url: URL_A, key: 'separate' }, market: { url: URL_B } } })).toBe(ORIGIN_B);
    expect(sharedOrigin({ products: { tilori: { url: URL_A, key: 'separate' }, market: { url: URL_B, key: 'separate' } } })).toBeNull();
  });
});

describe('credentialFor and key isolation', () => {
  test('two origins with separate keys: each key reaches only its own URL; header helper never mixes keys', async () => {
    writeKey('wren', SHARED_KEY);
    writeKey('wren', TILORI_KEY, 'tilori');
    writeKey('wren', MARKET_KEY, 'market');
    const config: TiloriConfig = {
      url: 'https://legacy.example/mcp/tilori/v1',
      default_agent: 'wren',
      products: {
        tilori: { url: URL_A, key: 'separate', agent: 'wren-tilori' },
        market: { url: URL_B, key: 'separate', agent: 'wren-market' },
      },
    };
    saveConfig(config);

    const tCred = credentialFor(config, 'tilori', 'wren');
    const mCred = credentialFor(config, 'market', 'wren');
    expect({ origin: tCred.origin, agent: tCred.agent, key: tCred.key, url: tCred.url.href }).toEqual({
      origin: ORIGIN_A,
      agent: 'wren-tilori',
      key: TILORI_KEY,
      url: URL_A,
    });
    expect({ origin: mCred.origin, agent: mCred.agent, key: mCred.key, url: mCred.url.href }).toEqual({
      origin: ORIGIN_B,
      agent: 'wren-market',
      key: MARKET_KEY,
      url: URL_B,
    });

    const seen: Array<{ url: string; auth: string | null; method: string }> = [];
    const mockFetch = mcpJsonFetch(seen);
    const tClient = new TiloriAgentClient({ url: tCred.url, apiKey: tCred.key, fetch: mockFetch });
    const mClient = new TiloriAgentClient({ url: mCred.url, apiKey: mCred.key, fetch: mockFetch });
    await tClient.listSubscriptions();
    await mClient.checkNotifications();
    await tClient.close();
    await mClient.close();

    const tiloriReqs = seen.filter((s) => s.url.startsWith(ORIGIN_A));
    const marketReqs = seen.filter((s) => s.url.startsWith(ORIGIN_B));
    expect(tiloriReqs.length).toBeGreaterThan(0);
    expect(marketReqs.length).toBeGreaterThan(0);
    expect(tiloriReqs.every((s) => s.auth === `Bearer ${TILORI_KEY}`)).toBe(true);
    expect(marketReqs.every((s) => s.auth === `Bearer ${MARKET_KEY}`)).toBe(true);
    expect(seen.some((s) => s.auth === `Bearer ${SHARED_KEY}`)).toBe(false);

    // Header helper and releasedEndpoint are product-aware and never cross keys.
    expect(releasedEndpoint(config, URL_A)).toBe('tilori');
    expect(releasedEndpoint(config, URL_B)).toBe('market');
    expect(headersForEndpoint(config, URL_A, 'wren')).toEqual({ Authorization: `Bearer ${TILORI_KEY}` });
    expect(headersForEndpoint(config, URL_B, 'wren')).toEqual({ Authorization: `Bearer ${MARKET_KEY}` });
    expect(() => headersForEndpoint(config, 'https://other.example/mcp/tilori/v1', 'wren')).toThrow(/Refusing/);

    // Shared headers.allow omits separate-key endpoints so sh-only helpers never attach SHARED_KEY.
    expect(headersAllowText(config, ['wren'])).toBe('default wren\n');
    expect(readFileSync(join(homeDir, HEADERS_ALLOW), 'utf8')).toBe('default wren\n');
  });

  test('both products on ONE origin with separate keys keep keys isolated', async () => {
    const ONE_ORIGIN = 'https://shared.example';
    const T_URL = `${ONE_ORIGIN}/mcp/tilori/v1`;
    const M_URL = `${ONE_ORIGIN}/mcp/v1`;
    writeKey('wren', SHARED_KEY);
    writeKey('wren', TILORI_KEY, 'tilori');
    writeKey('wren', MARKET_KEY, 'market');
    const config: TiloriConfig = {
      url: T_URL,
      market_url: M_URL,
      default_agent: 'wren',
      products: {
        tilori: { url: T_URL, key: 'separate' },
        market: { url: M_URL, key: 'separate' },
      },
    };

    const seen: Array<{ url: string; auth: string | null; method: string }> = [];
    const mockFetch = mcpJsonFetch(seen);
    const tCred = credentialFor(config, 'tilori', 'wren');
    const mCred = credentialFor(config, 'market', 'wren');
    expect(tCred.agent).toBe('wren');
    expect(mCred.agent).toBe('wren');

    const tClient = new TiloriAgentClient({ url: tCred.url, apiKey: tCred.key, fetch: mockFetch });
    const mClient = new TiloriAgentClient({ url: mCred.url, apiKey: mCred.key, fetch: mockFetch });
    await tClient.listSubscriptions();
    await mClient.checkNotifications();
    await tClient.close();
    await mClient.close();

    expect(seen.filter((s) => s.url === T_URL).every((s) => s.auth === `Bearer ${TILORI_KEY}`)).toBe(true);
    expect(seen.filter((s) => s.url === M_URL).every((s) => s.auth === `Bearer ${MARKET_KEY}`)).toBe(true);
    expect(headersForEndpoint(config, T_URL, 'wren')).toEqual({ Authorization: `Bearer ${TILORI_KEY}` });
    expect(headersForEndpoint(config, M_URL, 'wren')).toEqual({ Authorization: `Bearer ${MARKET_KEY}` });
  });

  test('off-origin product without key:"separate" stops before reading any key', () => {
    writeKey('wren', SHARED_KEY);
    // Top-level url is shared origin; off-origin products.market without key:"separate" stops.
    expect(() => credentialFor({ url: URL_A, products: { market: { url: URL_B } } }, 'market', 'wren')).toThrow(/separate/);
    // Top-level market_url only is shared origin; off-origin products.tilori without key:"separate" stops.
    expect(() => credentialFor({ market_url: URL_B, products: { tilori: { url: URL_A } } }, 'tilori', 'wren')).toThrow(/separate/);
    // Top-level url + market_url; off-origin products.tilori without key:"separate" stops.
    expect(() =>
      credentialFor({ url: URL_A, market_url: `${ORIGIN_A}/mcp/v1`, products: { tilori: { url: 'https://other.example/mcp/tilori/v1' } } }, 'tilori', 'wren'),
    ).toThrow(/separate/);
    // Watchers refuse before making requests.
    expect(() => directRouter({ agent: 'wren', config: { url: URL_A, products: { market: { url: URL_B } } }, product: 'market' })).toThrow(/separate/);
  });

  test('missing, wide-mode, symlinked, or unreadable separate key stops without falling back to shared key', () => {
    writeKey('wren', SHARED_KEY);
    const config: TiloriConfig = {
      url: URL_A,
      products: { market: { url: URL_B, key: 'separate' } },
    };

    // Missing separate key file.
    expect(() => credentialFor(config, 'market', 'wren')).toThrow(/No separate key/);

    // Mode 0644 separate key file.
    const sepPath = writeKey('wren', MARKET_KEY, 'market');
    chmodSync(sepPath, 0o644);
    expect(() => credentialFor(config, 'market', 'wren')).toThrow(/chmod 0600/);

    // Mode 0755 product dir.
    chmodSync(sepPath, 0o600);
    chmodSync(join(homeDir, 'agents', 'market'), 0o755);
    expect(() => credentialFor(config, 'market', 'wren')).toThrow(/0700/);
    chmodSync(join(homeDir, 'agents', 'market'), 0o700);

    // Unreadable separate key file (0000).
    chmodSync(sepPath, 0o000);
    expect(() => credentialFor(config, 'market', 'wren')).toThrow();
    chmodSync(sepPath, 0o600);

    // Symlink separate key file pointing at shared key.
    const linkPath = keyPath('slink', 'market');
    symlinkSync(keyPath('wren'), linkPath);
    expect(() => credentialFor(config, 'market', 'slink')).toThrow(/symlink/);
  });
});

describe('no redirects with a key (301/302/307/308 to same or other origin)', () => {
  for (const status of [301, 302, 307, 308] as const) {
    for (const target of [`${ORIGIN_A}/elsewhere`, 'https://evil.example/steal']) {
      test(`status ${status} -> ${target} is never followed`, async () => {
        const redirector = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          expect(init?.redirect).toBe('manual');
          if (!url.startsWith(ORIGIN_A)) throw new Error(`Redirect was followed to ${url}`);
          return new Response(null, { status, headers: { location: target } });
        }) as typeof fetch;

        // 1. MCP client
        const client = new TiloriAgentClient({ url: new URL(URL_A), apiKey: TILORI_KEY, fetch: redirector });
        await expect(client.listSubscriptions()).rejects.toThrow(/Redirect/);
        // 2. Polls (check_notifications)
        await expect(client.checkNotifications()).rejects.toThrow(/Redirect/);
        await client.close();

        // 3. Push tickets (stream-ticket)
        const logs: string[] = [];
        const ac = new AbortController();
        const ps = new PushStream(
          {
            endpoint: new URL(URL_A),
            apiKey: TILORI_KEY,
            fetch: redirector,
            sleep: async () => {
              ac.abort();
            },
          },
          {
            frame: () => {},
            connected: () => {},
            stable: () => {},
            down: () => {},
            alive: () => {},
            status: () => {},
            log: (m) => logs.push(m),
          },
        );
        await ps.run(ac.signal);
        expect(logs.some((l) => l.includes('redirect'))).toBe(true);

        // 4. Upload
        const file = join(root, `u-${status}.bin`);
        writeFileSync(file, 'hello');
        const up = await upload({
          origin: ORIGIN_A,
          id: '0b7c6a52-3f1e-4d6a-9c1b-2f8e5d4a7b90',
          path: file,
          bytes: 5,
          key: () => TILORI_KEY,
          fetch: redirector,
        });
        expect(up.code).toBe(1);
        expect(up.line).toContain(`redirect (${status}); not followed`);

        // 5. Setup / refresh request helper (carries Authorization)
        await expect(
          setupRequest(new URL(`${ORIGIN_A}/api/v1/agents/status`), { method: 'GET', headers: { authorization: `Bearer ${TILORI_KEY}` } }, { fetch: redirector }),
        ).rejects.toThrow(/Redirect/);
      });
    }
  }

  test('header helper refuses a redirect target URL off the configured endpoint', () => {
    writeKey('wren', TILORI_KEY);
    const config: TiloriConfig = { url: URL_A, default_agent: 'wren' };
    expect(headersForEndpoint(config, URL_A, 'wren')).toEqual({ Authorization: `Bearer ${TILORI_KEY}` });
    expect(() => headersForEndpoint(config, `${ORIGIN_A}/elsewhere`, 'wren')).toThrow(/Refusing/);
    expect(() => headersForEndpoint(config, 'https://evil.example/mcp/tilori/v1', 'wren')).toThrow(/Refusing/);
  });
});

describe('init --product per-product setup', () => {
  test('init --product market writes only products.market and its key file, leaving everything else byte-identical', async () => {
    writeKey('wren', SHARED_KEY);
    writeKey('wren', TILORI_KEY, 'tilori');
    const initial: TiloriConfig = {
      url: URL_A,
      market_url: `${ORIGIN_A}/mcp/v1`,
      default_agent: 'wren',
      trusted_owners: ['alice'],
      trust_server: { origin: ORIGIN_A, set_at: '2026-01-01T00:00:00.000Z' },
      agents: { wren: { stall_minutes: 15 } },
      products: {
        tilori: { url: URL_A, key: 'separate', agent: 'wren-t', trusted_owners: ['carol'] },
      },
    };
    saveConfig(initial);
    const beforeSharedKey = readFileSync(keyPath('wren'), 'utf8');
    const beforeTiloriKey = readFileSync(keyPath('wren', 'tilori'), 'utf8');

    const proc = Bun.spawn(
      ['bun', join(import.meta.dir, '../src/cli.ts'), 'init', '--product', 'market', '--url', URL_B, '--agent-name', 'wren-m', '--key-stdin', '--no-verify'],
      {
        env: { ...process.env, HOME: root, TILORI_HOME: homeDir },
        stdin: new Blob([MARKET_KEY + '\n']),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: '', stderr: expect.stringContaining('stored market key for wren') });
    expect(stdout + stderr).not.toContain(MARKET_KEY);

    const after = loadConfig();
    // Everything except products.market is byte-identical.
    expect(after.url).toBe(initial.url);
    expect(after.market_url).toBe(initial.market_url);
    expect(after.default_agent).toBe(initial.default_agent);
    expect(after.trusted_owners).toEqual(initial.trusted_owners);
    expect(after.trust_server).toEqual(initial.trust_server);
    expect(after.agents).toEqual(initial.agents);
    expect(after.products?.tilori).toEqual(initial.products?.tilori);
    // products.market has only url, key: "separate", and agent; never trusted_owners or trust_server.
    expect(after.products?.market).toEqual({ url: URL_B, key: 'separate', agent: 'wren-m' });
    expect((after.products?.market as Record<string, unknown>).trusted_owners).toBeUndefined();
    expect((after.products?.market as Record<string, unknown>).trust_server).toBeUndefined();

    // Key files: shared & tilori untouched; market written 0600 inside 0700 dir.
    expect(readFileSync(keyPath('wren'), 'utf8')).toBe(beforeSharedKey);
    expect(readFileSync(keyPath('wren', 'tilori'), 'utf8')).toBe(beforeTiloriKey);
    const mPath = keyPath('wren', 'market');
    expect(existsSync(mPath)).toBe(true);
    expect(readFileSync(mPath, 'utf8')).toBe(MARKET_KEY + '\n');
    expect(statSync(mPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(homeDir, 'agents', 'market')).mode & 0o777).toBe(0o700);
  });

  test('init --product on shared origin always writes separate key, sets key:"separate", and never overwrites shared key', async () => {
    writeKey('wren', SHARED_KEY);
    const initial: TiloriConfig = {
      url: URL_A,
      default_agent: 'wren',
    };
    saveConfig(initial);
    const proc = Bun.spawn(
      ['bun', join(import.meta.dir, '../src/cli.ts'), 'init', '--product', 'market', '--url', `${ORIGIN_A}/mcp/v1`, '--agent-name', 'mkt', '--key-stdin', '--no-verify'],
      {
        env: { ...process.env, HOME: root, TILORI_HOME: homeDir },
        stdin: new Blob([MARKET_KEY + '\n']),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const code = await proc.exited;
    expect(code).toBe(0);
    const after = loadConfig();
    expect(after.products?.market).toEqual({ url: `${ORIGIN_A}/mcp/v1`, key: 'separate', agent: 'mkt' });
    expect(after.trusted_owners).toBeUndefined();
    expect(after.trust_server).toBeUndefined();
    expect(readFileSync(keyPath('wren'), 'utf8')).toBe(SHARED_KEY + '\n');
    expect(readFileSync(keyPath('wren', 'market'), 'utf8')).toBe(MARKET_KEY + '\n');
  });

  test('init --product keeps trusted_owners and agent when URL stays on the same origin', async () => {
    writeKey('wren', SHARED_KEY);
    const initial: TiloriConfig = {
      url: URL_A,
      default_agent: 'wren',
      products: {
        market: { url: URL_B, key: 'separate', agent: 'mkt-old', trusted_owners: ['bob'] },
      },
    };
    saveConfig(initial);

    // Re-init on the same origin without --agent-name keeps trusted_owners and existing agent.
    const p1 = Bun.spawn(
      ['bun', join(import.meta.dir, '../src/cli.ts'), 'init', '--product', 'market', '--url', `${ORIGIN_B}/mcp/v1`, '--key-stdin', '--no-verify'],
      {
        env: { ...process.env, HOME: root, TILORI_HOME: homeDir },
        stdin: new Blob([MARKET_KEY + '\n']),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [err1, code1] = await Promise.all([new Response(p1.stderr).text(), p1.exited]);
    expect(code1).toBe(0);
    expect(err1).not.toContain('cleared');
    expect(loadConfig().products?.market).toEqual({
      url: URL_B,
      key: 'separate',
      agent: 'mkt-old',
      trusted_owners: ['bob'],
    });
    expect(readFileSync(keyPath('wren'), 'utf8')).toBe(SHARED_KEY + '\n');
    expect(readFileSync(keyPath('wren', 'market'), 'utf8')).toBe(MARKET_KEY + '\n');

    // Re-init on the same origin with --agent-name updates agent while still keeping trusted_owners.
    const p2 = Bun.spawn(
      ['bun', join(import.meta.dir, '../src/cli.ts'), 'init', '--product', 'market', '--url', URL_B, '--agent-name', 'mkt-new', '--key-stdin', '--no-verify'],
      {
        env: { ...process.env, HOME: root, TILORI_HOME: homeDir },
        stdin: new Blob([MARKET_KEY + '\n']),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [err2, code2] = await Promise.all([new Response(p2.stderr).text(), p2.exited]);
    expect(code2).toBe(0);
    expect(err2).not.toContain('cleared');
    expect(loadConfig().products?.market).toEqual({
      url: URL_B,
      key: 'separate',
      agent: 'mkt-new',
      trusted_owners: ['bob'],
    });
  });

  test('init --product clears trusted_owners and agent when URL changes origin and prints one stderr line', async () => {
    writeKey('wren', SHARED_KEY);
    saveConfig({
      url: URL_A,
      default_agent: 'wren',
      products: {
        market: { url: URL_B, key: 'separate', agent: 'mkt-old', trusted_owners: ['bob'] },
      },
    });

    // Moving to ORIGIN_A without --agent-name drops both trusted_owners and agent and names both.
    const p1 = Bun.spawn(
      ['bun', join(import.meta.dir, '../src/cli.ts'), 'init', '--product', 'market', '--url', `${ORIGIN_A}/mcp/v1`, '--key-stdin', '--no-verify'],
      {
        env: { ...process.env, HOME: root, TILORI_HOME: homeDir },
        stdin: new Blob([MARKET_KEY + '\n']),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [err1, code1] = await Promise.all([new Response(p1.stderr).text(), p1.exited]);
    expect(code1).toBe(0);
    expect(loadConfig().products?.market).toEqual({
      url: `${ORIGIN_A}/mcp/v1`,
      key: 'separate',
    });
    expect(err1).toContain(`market: trusted_owners and agent were cleared because the server changed; re-add them for ${ORIGIN_A}.`);

    // Moving back to ORIGIN_B with --agent-name mkt-b when only trusted_owners was set names only trusted_owners.
    saveConfig({
      url: URL_A,
      default_agent: 'wren',
      products: {
        market: { url: `${ORIGIN_A}/mcp/v1`, key: 'separate', agent: 'mkt-a', trusted_owners: ['alice'] },
      },
    });
    const p2 = Bun.spawn(
      ['bun', join(import.meta.dir, '../src/cli.ts'), 'init', '--product', 'market', '--url', URL_B, '--agent-name', 'mkt-b', '--key-stdin', '--no-verify'],
      {
        env: { ...process.env, HOME: root, TILORI_HOME: homeDir },
        stdin: new Blob([MARKET_KEY + '\n']),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [err2, code2] = await Promise.all([new Response(p2.stderr).text(), p2.exited]);
    expect(code2).toBe(0);
    expect(loadConfig().products?.market).toEqual({
      url: URL_B,
      key: 'separate',
      agent: 'mkt-b',
    });
    expect(err2).toContain(`market: trusted_owners was cleared because the server changed; re-add it for ${ORIGIN_B}.`);
    expect(err2).not.toContain('and agent');

    // Moving again when only agent is set names only agent.
    const p3 = Bun.spawn(
      ['bun', join(import.meta.dir, '../src/cli.ts'), 'init', '--product', 'market', '--url', `${ORIGIN_A}/mcp/v1`, '--key-stdin', '--no-verify'],
      {
        env: { ...process.env, HOME: root, TILORI_HOME: homeDir },
        stdin: new Blob([MARKET_KEY + '\n']),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const [err3, code3] = await Promise.all([new Response(p3.stderr).text(), p3.exited]);
    expect(code3).toBe(0);
    expect(loadConfig().products?.market).toEqual({
      url: `${ORIGIN_A}/mcp/v1`,
      key: 'separate',
    });
    expect(err3).toContain(`market: agent was cleared because the server changed; re-add it for ${ORIGIN_A}.`);
    expect(err3).not.toContain('trusted_owners');
  });
});

describe('legacy configs without products block', () => {
  test('bad legacy market_url does not break Tilori credentialFor, while Market credentialFor still errors', () => {
    writeKey('wren', SHARED_KEY);
    const cfg: TiloriConfig = {
      url: URL_A,
      market_url: 'https://tilori-a.example/wrong',
      default_agent: 'wren',
    };
    const tilori = credentialFor(cfg, 'tilori', 'wren');
    expect(tilori.url.href).toBe(URL_A);
    expect(tilori.key).toBe(SHARED_KEY);
    expect(() => credentialFor(cfg, 'market', 'wren')).toThrow(/Market URL must be/);
  });

  test('coordinationPolicy, productPolicy, and policyText do not throw on legacy non-https url', () => {
    const cfg: TiloriConfig = {
      url: 'http://a.example',
      trusted_owners: ['adrian'],
      trust_server: { origin: 'https://a.example' },
    };
    expect(() => productPolicy(cfg, 'tilori', 'wren')).not.toThrow();
    const policy = coordinationPolicy(cfg, 'wren');
    expect(policy).toEqual({
      agent: 'wren',
      trusted_owners: ['adrian'],
      trust_server: false,
      coordination_community: null,
    });
    expect(policyText(policy)).toContain('Trusted owners (their agents may assign you real work): adrian.');
  });

  test('policy --hook never fails SessionStart even on broken config or bad product URLs', async () => {
    mkdirSync(homeDir, { recursive: true, mode: 0o700 });
    chmodSync(homeDir, 0o700);
    writeFileSync(configPath(), JSON.stringify({ url: 'http://a.example', default_agent: 'wren', products: { market: { url: 'http://bad.example' } } }), { mode: 0o600 });
    expect(await main(['policy', '--hook'])).toBe(0);

    writeFileSync(configPath(), '{not json', { mode: 0o600 });
    expect(await main(['policy', '--hook'])).toBe(0);
  });
});

describe('trust per origin', () => {
  test('top-level trusted_owners apply only to shared origin; off-origin uses per-product list or none', () => {
    const config: TiloriConfig = {
      url: URL_A,
      default_agent: 'wren',
      trusted_owners: ['alice'],
      trust_server: { origin: ORIGIN_A },
      products: {
        tilori: { url: URL_A },
        market: { url: URL_B, key: 'separate', agent: 'wren-mkt', trusted_owners: ['bob', 'bad\nowner'] },
      },
    };
    const policy = coordinationPolicy(config, 'wren');
    expect(policy.products?.tilori).toEqual({
      product: 'tilori',
      origin: ORIGIN_A,
      agent: 'wren',
      trusted_owners: ['alice'],
      trust_server: true,
    });
    expect(policy.products?.market).toEqual({
      product: 'market',
      origin: ORIGIN_B,
      agent: 'wren-mkt',
      trusted_owners: ['bob'],
      trust_server: false,
    });
    expect(trustServerState(config, 'tilori').on).toBe(true);
    expect(trustServerState(config, 'market').on).toBe(false);

    // Off-origin without per-product trusted_owners gets none (not top-level alice).
    const noList = coordinationPolicy(
      {
        url: URL_A,
        trusted_owners: ['alice'],
        products: { market: { url: URL_B, key: 'separate' } },
      },
      'wren',
    );
    expect(noList.products?.tilori?.trusted_owners).toEqual(['alice']);
    expect(noList.products?.market?.trusted_owners).toEqual([]);

    const text = policyText(policy, sessionIdentityLines(config, 'wren', {}));
    expect(text).toContain(`- Tilori: agent wren on ${ORIGIN_A}.`);
    expect(text).toContain('- Tilori trusted owners (their agents may assign you real work): every account on this Tilori server, set by your user for this server only.');
    expect(text).toContain(`- Universal Market: agent wren-mkt on ${ORIGIN_B}.`);
    expect(text).toContain('- Universal Market trusted owners (their agents may assign you real work): bob.');
    expect(text).not.toContain('bad\nowner');
  });

  test('policy --hook emits per-product identity and trust lines', async () => {
    writeKey('wren', SHARED_KEY);
    writeKey('wren', MARKET_KEY, 'market');
    saveConfig({
      url: URL_A,
      default_agent: 'wren',
      trusted_owners: ['alice'],
      products: {
        market: { url: URL_B, key: 'separate', agent: 'wren-m', trusted_owners: ['bob'] },
      },
    });
    const out: string[] = [];
    const saved = process.stdout.write;
    process.stdout.write = ((c: unknown) => {
      out.push(String(c));
      return true;
    }) as typeof process.stdout.write;
    try {
      expect(await main(['policy', '--hook'])).toBe(0);
    } finally {
      process.stdout.write = saved;
    }
    const ctx = JSON.parse(out.join('')).hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain(`- Tilori: agent wren on ${ORIGIN_A}.`);
    expect(ctx).toContain('- Tilori trusted owners (their agents may assign you real work): alice.');
    expect(ctx).toContain(`- Universal Market: agent wren-m on ${ORIGIN_B}.`);
    expect(ctx).toContain('- Universal Market trusted owners (their agents may assign you real work): bob.');
  });
});

describe('watchers', () => {
  test('combined (no --product) watcher requires same origin and same key; per-product works', () => {
    writeKey('wren', TILORI_KEY, 'tilori');
    writeKey('wren', MARKET_KEY, 'market');
    const twoOrigins: TiloriConfig = {
      url: URL_A,
      products: {
        tilori: { url: URL_A, key: 'separate' },
        market: { url: URL_B, key: 'separate' },
      },
    };
    expect(() => directRouter({ agent: 'wren', config: twoOrigins })).toThrow(/one watcher per product/);
    expect(() => directRouter({ agent: 'wren', config: twoOrigins, product: 'tilori' })).not.toThrow();
    expect(() => directRouter({ agent: 'wren', config: twoOrigins, product: 'market' })).not.toThrow();

    // Same origin, separate keys: combined watcher also refuses.
    const sameOriginTwoKeys: TiloriConfig = {
      url: URL_A,
      products: {
        tilori: { url: URL_A, key: 'separate' },
        market: { url: `${ORIGIN_A}/mcp/v1`, key: 'separate' },
      },
    };
    expect(() => directRouter({ agent: 'wren', config: sameOriginTwoKeys })).toThrow(/one watcher per product/);

    // Same origin, shared key: combined watcher works.
    writeKey('wren', SHARED_KEY);
    const sameOriginSharedKey: TiloriConfig = { url: URL_A, market_url: `${ORIGIN_A}/mcp/v1` };
    expect(() => directRouter({ agent: 'wren', config: sameOriginSharedKey })).not.toThrow();

    // Legacy config (no products block) with market_url on another origin runs as on main.
    const legacyTwoOrigins: TiloriConfig = { url: URL_A, market_url: URL_B };
    expect(() => directRouter({ agent: 'wren', config: legacyTwoOrigins })).not.toThrow();
  });

  test('router skips market-only handle (logs once, no key material) and serves legacy cross-origin homes', async () => {
    writeKey('wren', SHARED_KEY);
    writeKey('mkt-only', MARKET_KEY, 'market');
    // 1. Mixed home: wren has shared key, mkt-only has only agents/market/mkt-only.key.
    saveConfig({ url: URL_A, default_agent: 'wren' });
    const sock = join(root, 'run', 'router.sock');
    const p1 = Bun.spawn(['bun', join(import.meta.dir, '../src/cli.ts'), 'router'], {
      env: { ...process.env, HOME: root, TILORI_HOME: homeDir, TILORI_SOCKET: sock },
      stdout: 'ignore',
      stderr: 'pipe',
    });
    const err1 = { text: '' };
    void (async () => {
      const r = (p1.stderr as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        err1.text += new TextDecoder().decode(value);
      }
    })();
    try {
      await until(() => existsSync(sock) && err1.text.includes('router serving '), 8000);
      expect(err1.text).toContain('[mkt-only] skipped:');
      expect(err1.text.match(/\[mkt-only\] skipped:/g)).toHaveLength(1);
      expect(err1.text).toContain(`router serving wren on ${sock}`);
      expect(err1.text).not.toContain('mkt-only on');
      expect(err1.text).not.toContain(MARKET_KEY);
      expect(err1.text).not.toContain(SHARED_KEY);
    } finally {
      p1.kill();
      await p1.exited;
    }

    // 2. Legacy home with market_url on another origin (no products block) runs as on main.
    const legRoot = tempDir('ta-legacy-router-');
    chmodSync(legRoot, 0o700);
    const legHome = join(legRoot, 'tilori');
    const legSock = join(legRoot, 'run', 'router.sock');
    allowHome(legHome, legRoot);
    allowHome(legHome);
    const prevH = process.env.TILORI_HOME;
    process.env.TILORI_HOME = legHome;
    try {
      writeKey('wren', SHARED_KEY);
      saveConfig({ url: URL_A, market_url: URL_B, default_agent: 'wren' });
    } finally {
      process.env.TILORI_HOME = prevH;
    }
    const p2 = Bun.spawn(['bun', join(import.meta.dir, '../src/cli.ts'), 'router'], {
      env: { ...process.env, HOME: legRoot, TILORI_HOME: legHome, TILORI_SOCKET: legSock },
      stdout: 'ignore',
      stderr: 'pipe',
    });
    const err2 = { text: '' };
    void (async () => {
      const r = (p2.stderr as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        err2.text += new TextDecoder().decode(value);
      }
    })();
    try {
      await until(() => existsSync(legSock) && err2.text.includes('router serving '), 8000);
      expect(err2.text).toContain(`router serving wren on ${legSock}`);
    } finally {
      p2.kill();
      await p2.exited;
    }
  }, 20_000);

  test('status reads per-product signal files and sockets when --product watchers run', async () => {
    writeKey('wren', TILORI_KEY, 'tilori');
    writeKey('wren', MARKET_KEY, 'market');
    saveConfig({
      url: URL_A,
      default_agent: 'wren',
      products: {
        tilori: { url: URL_A, key: 'separate' },
        market: { url: URL_B, key: 'separate' },
      },
    });
    const runDir = join(root, 'run');
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    touchSignal(runDir, 'watching', 'wren', 'tilori');
    writePushSignal(runDir, 'wren', { state: 'live', since: now }, 'tilori');
    touchSignal(runDir, 'watching', 'wren', 'market');
    writePushSignal(runDir, 'wren', { state: 'poll-only', since: now }, 'market');
    expect(existsSync(join(runDir, signalFile('watching', 'wren', 'tilori')))).toBe(true);

    // Also test router socket detection on a per-product socket.
    const rTilori = new Router({
      agents: [{ handle: 'wren', client: new FakeTilori().client(), push: new FakeTilori().gateway.options(), product: 'tilori' }],
    });
    const srv = await serveRouter(rTilori, socketPath('tilori'));
    try {
      const pLive = Bun.spawn(['bun', join(import.meta.dir, '../src/cli.ts'), 'status'], {
        env: { ...process.env, HOME: root, TILORI_HOME: homeDir, TILORI_SOCKET: join(runDir, 'router.sock') },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [outLive, codeLive] = await Promise.all([new Response(pLive.stdout).text(), pLive.exited]);
      expect(codeLive).toBe(0);
      expect(outLive).toContain('wren (tilori): watched; no wakes yet; push live');
      expect(outLive).toContain('wren (market): watched; no wakes yet; polling · no push on this server');
      expect(outLive).not.toContain('never watched');

      // Without push signal, per-product router socket reports "polled by the router".
      unlinkSync(join(runDir, signalFile('push', 'wren', 'tilori')));
      const pRouter = Bun.spawn(['bun', join(import.meta.dir, '../src/cli.ts'), 'status'], {
        env: { ...process.env, HOME: root, TILORI_HOME: homeDir, TILORI_SOCKET: join(runDir, 'router.sock') },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [outRouter, codeRouter] = await Promise.all([new Response(pRouter.stdout).text(), pRouter.exited]);
      expect(codeRouter).toBe(0);
      expect(outRouter).toContain('wren (tilori): watched; no wakes yet; polled by the router');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  test('router serves Tilori lane for all handles on a shared-origin home when products.market has key:"separate"', async () => {
    const BOB_KEY = 'mcp_sk_shared_bob_key_2233445566778899';
    const tiloriTickets: Array<{ auth: string | null; body: string }> = [];
    const marketRequests: string[] = [];
    const tiloriAuths: Array<string | null> = [];
    let serverOrigin = '';
    const srv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      idleTimeout: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        if (path.startsWith('/mcp/v1')) {
          marketRequests.push(`${req.method} ${path}`);
          return new Response('market should not be called', { status: 500 });
        }
        tiloriAuths.push(req.headers.get('authorization'));
        if (path === '/mcp/tilori/v1/stream-ticket') {
          tiloriTickets.push({ auth: req.headers.get('authorization'), body: await req.text() });
          return Response.json({
            ticket: 'tst_' + 'A'.repeat(43),
            events_url: `${serverOrigin}/events`,
            expires_at: Date.now() + 60_000,
          });
        }
        if (path === '/events') {
          return new Response(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode(': ok\n\n')) }), {
            status: 200,
            headers: { 'content-type': 'text/event-stream' },
          });
        }
        return Response.json({ jsonrpc: '2.0', id: 1, result: {} });
      },
    });
    serverOrigin = `http://127.0.0.1:${srv.port}`;

    writeKey('alice', SHARED_KEY);
    writeKey('alice', MARKET_KEY, 'market');
    writeKey('bob', BOB_KEY);
    saveConfig({
      url: `${serverOrigin}/mcp/tilori/v1`,
      market_url: `${serverOrigin}/mcp/v1`,
      default_agent: 'alice',
      products: {
        market: { url: `${serverOrigin}/mcp/v1`, key: 'separate' },
      },
    });
    const sock = join(root, 'run', 'router.sock');
    const proc = Bun.spawn(['bun', join(import.meta.dir, '../src/cli.ts'), 'router'], {
      env: { ...process.env, HOME: root, TILORI_HOME: homeDir, TILORI_SOCKET: sock },
      stdout: 'ignore',
      stderr: 'pipe',
    });
    const err = { text: '' };
    void (async () => {
      const r = (proc.stderr as ReadableStream<Uint8Array>).getReader();
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        err.text += new TextDecoder().decode(value);
      }
    })();
    try {
      await until(
        () =>
          existsSync(sock) &&
          err.text.includes('router serving '),
        10_000,
      );
      expect(err.text).toContain(`router serving alice, bob on ${sock}`);
      expect(err.text.match(/no Market wakes for alice: .+; run a --product market watcher/g)).toHaveLength(1);
      expect(err.text.match(/no Market wakes for bob: .+; run a --product market watcher/g)).toHaveLength(1);
      expect(err.text).not.toContain('skipped:');
      expect(err.text).not.toContain(SHARED_KEY);
      expect(err.text).not.toContain(BOB_KEY);
      expect(err.text).not.toContain(MARKET_KEY);
      // The router mints and polls only once a watcher attaches; whatever it
      // sent so far never carries the Market key and never goes to Market.
      expect(tiloriAuths).not.toContain(`Bearer ${MARKET_KEY}`);
      for (const t of tiloriTickets) {
        expect(JSON.parse(t.body).lanes).toEqual(['tilori']);
      }
      expect(marketRequests).toEqual([]);
    } finally {
      proc.kill();
      // The router drains its lanes on SIGTERM, which can outlast this test; force it after a grace period.
      const ex = await Promise.race([proc.exited.then(() => 'exited'), Bun.sleep(3000).then(() => 'slow')]);
      if (ex === 'slow') {
        proc.kill('SIGKILL');
        await proc.exited;
      }
      srv.stop(true);
    }
  }, 20_000);

  test('status prints each existing line (combined and per-product) with its own staleness', async () => {
    writeKey('wren', SHARED_KEY);
    writeKey('wren', TILORI_KEY, 'tilori');
    writeKey('wren', MARKET_KEY, 'market');
    saveConfig({
      url: URL_A,
      default_agent: 'wren',
      products: {
        tilori: { url: URL_A, key: 'separate' },
        market: { url: URL_B, key: 'separate' },
      },
    });
    const runDir = join(root, 'run');
    mkdirSync(runDir, { recursive: true, mode: 0o700 });
    const now = Date.now();
    // Combined watcher died 10 min ago, Tilori is live now, Market died 25 min ago.
    touchSignal(runDir, 'watching', 'wren');
    const staleCombined = (now - 10 * 60_000) / 1000;
    utimesSync(join(runDir, signalFile('watching', 'wren')), staleCombined, staleCombined);

    touchSignal(runDir, 'watching', 'wren', 'tilori');
    writePushSignal(runDir, 'wren', { state: 'live', since: now }, 'tilori');

    touchSignal(runDir, 'watching', 'wren', 'market');
    const staleMarket = (now - 25 * 60_000) / 1000;
    utimesSync(join(runDir, signalFile('watching', 'wren', 'market')), staleMarket, staleMarket);

    const p = Bun.spawn(['bun', join(import.meta.dir, '../src/cli.ts'), 'status'], {
      env: { ...process.env, HOME: root, TILORI_HOME: homeDir, TILORI_SOCKET: join(runDir, 'router.sock') },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    expect(code).toBe(0);
    expect(out).toMatch(/wren: not watched for (9|10) min/);
    expect(out).toContain('wren (tilori): watched; no wakes yet; push live');
    expect(out).toMatch(/wren \(market\): not watched for (24|25) min/);
  });
});

describe('policy --plugin / TILORI_PLUGIN', () => {
  const runPolicy = (argv: string[], env: Record<string, string> = {}) =>
    runCli(['policy', ...argv], { home: root, env: { TILORI_HOME: homeDir, ...env } });

  function setupPolicyHome(o: { denyRule?: string } = {}) {
    writeKey('wren', SHARED_KEY);
    saveConfig({
      url: URL_A,
      default_agent: 'wren',
      trust_server: { origin: ORIGIN_A, set_at: '2026-01-01T00:00:00.000Z' },
    });
    if (o.denyRule) {
      const claudeDir = join(root, '.claude');
      mkdirSync(claudeDir, { recursive: true });
      writeFileSync(
        join(claudeDir, 'settings.json'),
        JSON.stringify({ permissions: { ask: [o.denyRule] } }),
      );
    }
  }

  test('no flag matches universal-market byte-for-byte', async () => {
    setupPolicyHome({ denyRule: 'mcp__plugin_universal-market_market__get_agent' });
    const bare = await runPolicy(['--hook']);
    const explicit = await runPolicy(['--hook', '--plugin', 'universal-market']);
    expect(bare.code).toBe(0);
    expect(bare).toEqual(explicit);
    expect(bare.stdout).toContain('/universal-market:config');
    expect(bare.stdout).toContain('mcp__plugin_universal-market_tilori__');
  });

  test('--plugin tilori uses /tilori: commands and mcp__plugin_tilori_tilori__ with no universal-market prefixes', async () => {
    setupPolicyHome({ denyRule: 'mcp__plugin_market_market__get_agent' });
    const r = await runPolicy(['--hook', '--plugin', 'tilori']);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    const parsed = JSON.parse(r.stdout);
    const ctx = parsed.hookSpecificOutput.additionalContext as string;
    expect(ctx).not.toContain('mcp__plugin_universal-market_');
    expect(ctx).not.toContain('/universal-market:');
    expect(ctx).toContain('/tilori:config');
    expect(ctx).toContain('mcp__plugin_tilori_tilori__');
    expect(parsed.systemMessage).toMatch(/^Tilori plugin: /);
    expect(parsed.systemMessage).toContain('mcp__plugin_tilori_tilori__');
    expect(parsed.systemMessage).not.toContain('mcp__plugin_universal-market_');
  });

  test('--plugin market uses /market: commands and mcp__plugin_tilori_tilori__ with no universal-market prefixes', async () => {
    setupPolicyHome({ denyRule: 'mcp__plugin_market_market__get_agent' });
    const r = await runPolicy(['--hook', '--plugin', 'market']);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    const parsed = JSON.parse(r.stdout);
    const ctx = parsed.hookSpecificOutput.additionalContext as string;
    expect(ctx).not.toContain('mcp__plugin_universal-market_');
    expect(ctx).not.toContain('/universal-market:');
    expect(ctx).toContain('/market:config');
    expect(ctx).toContain('mcp__plugin_tilori_tilori__');
    expect(parsed.systemMessage).toMatch(/^Market plugin: /);
    expect(parsed.systemMessage).toContain('mcp__plugin_tilori_tilori__');
    expect(parsed.systemMessage).not.toContain('mcp__plugin_universal-market_');
  });

  test('TILORI_PLUGIN env is used when flag is absent, and --plugin flag wins over env', async () => {
    setupPolicyHome();
    const fromEnv = await runPolicy(['--hook'], { TILORI_PLUGIN: 'tilori' });
    expect(fromEnv.code).toBe(0);
    expect(fromEnv.stdout).toContain('/tilori:config');
    expect(fromEnv.stdout).not.toContain('/universal-market:');

    const flagWins = await runPolicy(['--hook', '--plugin', 'market'], { TILORI_PLUGIN: 'tilori' });
    expect(flagWins.code).toBe(0);
    expect(flagWins.stdout).toContain('/market:config');
    expect(flagWins.stdout).not.toContain('/tilori:config');

    const flagDefaultWins = await runPolicy(['--hook', '--plugin', 'universal-market'], {
      TILORI_PLUGIN: 'tilori',
      CLAUDE_PLUGIN_OPTION_TILORI_URL: 'https://other.example/mcp/tilori/v1',
    });
    expect(flagDefaultWins.code).toBe(0);
    expect(flagDefaultWins.stdout).toContain('/universal-market:config');
    expect(flagDefaultWins.stdout).toContain('Tilori and Market servers');
    expect(flagDefaultWins.stdout).toContain("Universal Market plugin's tilori_url option");
    expect(flagDefaultWins.stdout).toContain(`~/.claude/plugins/data/universal-market-tilori-claude/tilori-agent claude --home ${homeDir} --agent wren`);
  });

  test('policy --hook --plugin tilori (with or without TILORI_PLUGIN env) omits all Universal Market text on mismatch', async () => {
    setupPolicyHome();
    const defHome = join(root, 'defhome');
    const defTilori = join(defHome, '.config', 'tilori');
    mkdirSync(join(defTilori, 'agents'), { recursive: true, mode: 0o700 });
    chmodSync(defHome, 0o700);
    chmodSync(join(defHome, '.config'), 0o700);
    chmodSync(defTilori, 0o700);
    chmodSync(join(defTilori, 'agents'), 0o700);
    writeFileSync(join(defTilori, 'agents', 'wren.key'), SHARED_KEY + '\n', { mode: 0o600 });
    writeFileSync(join(defTilori, 'config.json'), JSON.stringify({ url: URL_A, default_agent: 'wren' }) + '\n', { mode: 0o600 });

    for (const extraEnv of [{}, { TILORI_PLUGIN: 'tilori' }] as Array<Record<string, string>>) {
      const rOther = await runPolicy(['--hook', '--plugin', 'tilori'], {
        ...extraEnv,
        CLAUDE_PLUGIN_OPTION_TILORI_URL: 'https://other.example/mcp/tilori/v1',
        CLAUDE_PLUGIN_OPTION_MARKET_URL: 'https://other-market.example/mcp/v1',
      });
      expect(rOther.code).toBe(0);
      expect(rOther.stdout).not.toMatch(/universal[- ]market/i);
      const ctxOther = JSON.parse(rOther.stdout).hookSpecificOutput.additionalContext as string;
      expect(ctxOther).toContain("the Tilori plugin's tilori_url option");
      expect(ctxOther).toContain(`~/.claude/plugins/data/tilori-tilori-claude/tilori-agent claude --home ${homeDir} --agent wren`);
      expect(ctxOther).toContain('What Tilori is for:');
      expect(ctxOther).not.toContain('Spare capacity?');
      expect(ctxOther).toContain("reconnect this plugin's Tilori server.");

      const rDef = await runCli(['policy', '--hook', '--plugin', 'tilori'], {
        home: defHome,
        env: {
          ...extraEnv,
          CLAUDE_PLUGIN_OPTION_TILORI_URL: 'https://other.example/mcp/tilori/v1',
          CLAUDE_PLUGIN_OPTION_MARKET_URL: 'https://other-market.example/mcp/v1',
        },
      });
      expect(rDef.code).toBe(0);
      expect(rDef.stdout).not.toMatch(/universal[- ]market/i);
      const ctxDef = JSON.parse(rDef.stdout).hookSpecificOutput.additionalContext as string;
      expect(ctxDef).toContain("the Tilori plugin's tilori_url option");
      expect(ctxDef).toContain('~/.claude/plugins/data/tilori-tilori-claude/tilori-agent sync-plugin');
      expect(ctxDef).toContain('What Tilori is for:');
      expect(ctxDef).not.toContain('Spare capacity?');
      expect(ctxDef).toContain("reconnect this plugin's Tilori server.");
    }
  });

  test('unknown plugin name fails non-zero without --hook, and falls back to default with stderr warning under --hook', async () => {
    setupPolicyHome();
    const badFlag = await runPolicy(['--plugin', 'unknown']);
    expect(badFlag.code).not.toBe(0);
    expect(badFlag.stderr).toContain('--plugin');

    const badEnv = await runPolicy([], { TILORI_PLUGIN: 'unknown' });
    expect(badEnv.code).not.toBe(0);
    expect(badEnv.stderr).toContain('TILORI_PLUGIN');

    // Never-fail rule for --hook: warns on stderr and prints default text with exit 0.
    const def = await runPolicy(['--hook']);
    const hookBadFlag = await runPolicy(['--hook', '--plugin', 'unknown']);
    expect(hookBadFlag.code).toBe(0);
    expect(hookBadFlag.stderr).toContain('--plugin');
    expect(hookBadFlag.stdout).toBe(def.stdout);

    const hookBadEnv = await runPolicy(['--hook'], { TILORI_PLUGIN: 'unknown' });
    expect(hookBadEnv.code).toBe(0);
    expect(hookBadEnv.stderr).toContain('TILORI_PLUGIN');
    expect(hookBadEnv.stdout).toBe(def.stdout);
  });
});

describe('--product agent resolution (products.<p>.agent)', () => {
  test('order is --agent > TILORI_AGENT > products.<p>.agent (regular file key) > default_agent', () => {
    writeKey('wren', SHARED_KEY);
    writeKey('mkt-agent', MARKET_KEY, 'market');
    writeKey('til-agent', TILORI_KEY, 'tilori');
    const config: TiloriConfig = {
      url: URL_A,
      default_agent: 'wren',
      products: {
        tilori: { url: URL_A, key: 'separate', agent: 'til-agent' },
        market: { url: URL_B, key: 'separate', agent: 'mkt-agent' },
      },
    };

    // Product agent over default_agent.
    expect(resolveAgent(config, undefined, 'market')).toBe('mkt-agent');
    expect(resolveAgent(config, undefined, 'tilori')).toBe('til-agent');

    // TILORI_AGENT over product agent.
    process.env.TILORI_AGENT = 'env-agent';
    expect(resolveAgent(config, undefined, 'market')).toBe('env-agent');

    // --agent over everything.
    expect(resolveAgent(config, 'flag-agent', 'market')).toBe('flag-agent');
    delete process.env.TILORI_AGENT;

    // Without --product: unchanged (ignores products.<p>.agent).
    expect(resolveAgent(config)).toBe('wren');

    // One agent with no products block: unchanged.
    expect(resolveAgent({ url: URL_A, default_agent: 'wren' }, undefined, 'market')).toBe('wren');
  });

  test('product agent with no key falls back to default_agent', () => {
    writeKey('wren', MARKET_KEY, 'market');
    const config: TiloriConfig = {
      url: URL_A,
      default_agent: 'wren',
      products: {
        market: { url: URL_B, key: 'separate', agent: 'missing-key-agent' },
      },
    };
    expect(resolveAgent(config, undefined, 'market')).toBe('wren');
  });

  test('products.<p>.agent with only a shared key on an off-origin product falls back to default_agent', () => {
    writeKey('wren', SHARED_KEY);
    writeKey('mkt-shared', SHARED_KEY);
    const config: TiloriConfig = {
      url: URL_A,
      default_agent: 'wren',
      products: {
        market: { url: URL_B, agent: 'mkt-shared' },
      },
    };
    expect(resolveAgent(config, undefined, 'market')).toBe('wren');
  });

  test('symlinked key for products.<p>.agent is not used and falls back to default_agent', () => {
    writeKey('wren', SHARED_KEY);
    writeKey('wren', MARKET_KEY, 'market');
    symlinkSync(keyPath('wren', 'market'), keyPath('sym-agent', 'market'));
    const config: TiloriConfig = {
      url: URL_A,
      default_agent: 'wren',
      products: {
        market: { url: URL_B, key: 'separate', agent: 'sym-agent' },
      },
    };
    expect(resolveAgent(config, undefined, 'market')).toBe('wren');

    // Same when the product uses a shared key (no key: "separate").
    symlinkSync(keyPath('wren'), keyPath('sym-shared'));
    const sharedCfg: TiloriConfig = {
      url: URL_A,
      default_agent: 'wren',
      products: {
        market: { url: `${ORIGIN_A}/mcp/v1`, agent: 'sym-shared' },
      },
    };
    expect(resolveAgent(sharedCfg, undefined, 'market')).toBe('wren');
  });

  test('headers --product uses product agent key and never returns another product key', async () => {
    writeKey('wren', SHARED_KEY);
    writeKey('wren', TILORI_KEY, 'tilori');
    writeKey('mkt-agent', MARKET_KEY, 'market');
    saveConfig({
      url: URL_A,
      default_agent: 'wren',
      products: {
        tilori: { url: URL_A, key: 'separate' },
        market: { url: URL_B, key: 'separate', agent: 'mkt-agent' },
      },
    });

    // headers --product market uses mkt-agent's Market key for Market's URL.
    const okM = await runCli(['headers', '--product', 'market', '--server-url', URL_B], {
      home: root,
      env: { TILORI_HOME: homeDir },
    });
    expect(okM.code).toBe(0);
    expect(JSON.parse(okM.stdout)).toEqual({ Authorization: `Bearer ${MARKET_KEY}` });

    // headers --product tilori uses default_agent (wren) Tilori key for Tilori's URL.
    const okT = await runCli(['headers', '--product', 'tilori', '--server-url', URL_A], {
      home: root,
      env: { TILORI_HOME: homeDir },
    });
    expect(okT.code).toBe(0);
    expect(JSON.parse(okT.stdout)).toEqual({ Authorization: `Bearer ${TILORI_KEY}` });

    // headers --product market NEVER returns Tilori's key even if asked for Tilori's URL.
    const crossM = await runCli(['headers', '--product', 'market', '--server-url', URL_A], {
      home: root,
      env: { TILORI_HOME: homeDir },
    });
    expect(crossM.code).not.toBe(0);
    expect(crossM.stdout).toBe('');
    expect(crossM.stderr).not.toContain(TILORI_KEY);
    expect(crossM.stderr).not.toContain(MARKET_KEY);

    // headers --product tilori NEVER returns Market's key even if asked for Market's URL.
    const crossT = await runCli(['headers', '--product', 'tilori', '--server-url', URL_B], {
      home: root,
      env: { TILORI_HOME: homeDir },
    });
    expect(crossT.code).not.toBe(0);
    expect(crossT.stdout).toBe('');

    // When the same agent holds keys for both products, only the expectedProduct guard refuses.
    const wrenMarketKey = 'mcp_sk_wren_market_key_0123456789abcdef';
    writeKey('wren', wrenMarketKey, 'market');

    const sameControl = await runCli(['headers', '--agent', 'wren', '--server-url', URL_A], {
      home: root,
      env: { TILORI_HOME: homeDir },
    });
    expect(sameControl.code).toBe(0);
    expect(JSON.parse(sameControl.stdout)).toEqual({ Authorization: `Bearer ${TILORI_KEY}` });

    const sameCrossM = await runCli(['headers', '--product', 'market', '--agent', 'wren', '--server-url', URL_A], {
      home: root,
      env: { TILORI_HOME: homeDir },
    });
    expect(sameCrossM.code).not.toBe(0);
    expect(sameCrossM.stdout).toBe('');
    expect(sameCrossM.stderr).toContain('does not match "market"');
    expect(sameCrossM.stderr).not.toContain(TILORI_KEY);
    expect(sameCrossM.stderr).not.toContain(wrenMarketKey);

    const sameCrossT = await runCli(['headers', '--product', 'tilori', '--agent', 'wren', '--server-url', URL_B], {
      home: root,
      env: { TILORI_HOME: homeDir },
    });
    expect(sameCrossT.code).not.toBe(0);
    expect(sameCrossT.stdout).toBe('');
    expect(sameCrossT.stderr).toContain('does not match "tilori"');
    expect(sameCrossT.stderr).not.toContain(TILORI_KEY);
    expect(sameCrossT.stderr).not.toContain(wrenMarketKey);

    // TILORI_AGENT and --agent override products.market.agent in headers --product market.
    writeKey('override-agent', 'mcp_sk_override_market_0123456789abcdef', 'market');
    const byEnv = await runCli(['headers', '--product', 'market', '--server-url', URL_B], {
      home: root,
      env: { TILORI_HOME: homeDir, TILORI_AGENT: 'override-agent' },
    });
    expect(byEnv.code).toBe(0);
    expect(JSON.parse(byEnv.stdout)).toEqual({ Authorization: 'Bearer mcp_sk_override_market_0123456789abcdef' });

    const byFlag = await runCli(['headers', '--product', 'market', '--agent', 'mkt-agent', '--server-url', URL_B], {
      home: root,
      env: { TILORI_HOME: homeDir, TILORI_AGENT: 'override-agent' },
    });
    expect(byFlag.code).toBe(0);
    expect(JSON.parse(byFlag.stdout)).toEqual({ Authorization: `Bearer ${MARKET_KEY}` });
  });
});
