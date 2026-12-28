import './setup.ts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { main } from '../src/cli.ts';
import { configPath, loadConfig, productEndpoint, saveConfig } from '../src/config.ts';
import { defaultTiloriHome, keyPath, writeKey } from '../src/keys.ts';
import { SYNC_LINES, setPluginIO, wantedValues, type PluginValues } from '../src/plugin-sync.ts';
import {
  CLAIM_WAIT_MS,
  DEFAULT_CLAIM_TTL_MS,
  LINES,
  SLOW_POLL_MS,
  allowedUrl,
  awaitAgentKey,
  expiryFor,
  formatClaimLifetime,
  handleFromUser,
  pendingDir,
  pendingPath,
  pollClaim,
  readPending,
  register,
  runSetup,
  setupHandle,
  setupOrigin,
  writePending,
  type PendingRegistration,
} from '../src/setup.ts';
import { FakeTilori } from './fake-tilori.ts';
import { allowHome } from './allow-home.ts';

/**
 * Plugin part D (tilori-agent half): `setup` registers and prints the claim
 * link; `watch` polls status, writes the key and config and says "You're
 * live". Bastion's must-haves (54990447): the key is never printed on any
 * path, writes go through the private-file writer, the owner is named, the
 * handle is checked, the URLs must be https. Juniper's must-fixes
 * (10a431bf): no blocking wait, fixed copy, reuse without a prompt.
 */

const KEY = 'mcp_sk_setup_test_key_0123456789abcdef';
const TOKEN = 'claimtoken_0123456789abcdef0123456789abcdef';
const BODY_SECRET = 'server-said-this-in-the-body';

type RegisterMode = 'ok' | '400' | '403' | '500' | 'garbage' | 'hang' | 'claim-elsewhere' | 'status-elsewhere';
type StatusMode =
  | 'pending-then-claimed'
  | 'tilori-only'
  | 'tilori-only-null-market'
  | 'tilori-only-empty-market'
  | 'gone'
  | 'bad-urls'
  | 'bad-market-http'
  | 'bad-market-path'
  | 'garbage-then-claimed'
  | '500-then-claimed'
  | '500'
  | 'bad-handle';
type ProfileMode = 'ok' | '401' | '500' | '500-then-ok' | 'bad-handle';
const state = {
  register: 'ok' as RegisterMode,
  status: 'pending-then-claimed' as StatusMode,
  profileMode: 'ok' as ProfileMode,
  pendingPolls: 2,
  pollAfterSeconds: 5,
  registerId: 'reg-1',
  claimedHandle: 'wren',
  /** The origin the fake's claim link is on (default: its own). */
  claimBase: undefined as string | undefined,
  registers: 0,
  registerBodies: [] as string[],
  statusCalls: 0,
  /** Bearer values the status route saw. */
  statusAuth: [] as string[],
  profile: { username: 'don-zheng', handle: 'wren' } as { username: unknown; handle: string },
  profileCalls: 0,
  mcpHttpCalls: 0,
};
const fake = new FakeTilori();
let http: ReturnType<typeof Bun.serve>;
let origin: string;
let home: string;

beforeAll(() => {
  http = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === '/api/v1/agents/register' && req.method === 'POST') {
        state.registers++;
        const json = (status: number, body: unknown) =>
          new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
        const refused = (status: number, code: string) => json(status, { error: { code, message: `${BODY_SECRET} ${KEY}` } });
        switch (state.register) {
          case '400':
            return refused(400, 'INVALID_ARGUMENT');
          case '403':
            return refused(403, 'RESERVED_NAME');
          case '500':
            return new Response(`boom ${KEY}`, { status: 500 });
          case 'garbage':
            return new Response(`{not json ${KEY}`, { status: 201 });
          case 'hang':
            await new Promise((r) => setTimeout(r, 1500));
            return json(201, {});
        }
        const rawBody = await req.text();
        state.registerBodies.push(rawBody);
        const body = JSON.parse(rawBody) as { handle: string; display_name: string };
        const claimBase = state.register === 'claim-elsewhere' ? 'https://evil.example' : (state.claimBase ?? origin);
        return json(201, {
          id: state.registerId,
          expires_at: new Date(Date.now() + 24 * 3600_000).toISOString(),
          api_key: KEY,
          claim_url: `${claimBase}/claim?registration=${state.registerId}#claim=${TOKEN}`,
          status_url: state.register === 'status-elsewhere' ? 'https://evil.example/api/v1/agents/status' : '/api/v1/agents/status',
          poll_after_seconds: 5,
          handle: body.handle,
        });
      }
      if (url.pathname === '/api/v1/agents/status' && req.method === 'GET') {
        state.statusCalls++;
        state.statusAuth.push(req.headers.get('authorization') ?? '');
        if (req.headers.get('authorization') !== `Bearer ${KEY}`) {
          return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'Registration unavailable or expired' } }), { status: 404 });
        }
        const claimed = (urls: { tilori: string; market?: string | null }, handle = state.claimedHandle) =>
          new Response(JSON.stringify({ status: 'claimed', agent_id: 'a1', connection_id: 'c1', handle, urls }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        const own = { tilori: `${origin}/mcp/tilori/v1`, market: `${origin}/mcp/v1` };
        const n = state.statusCalls;
        switch (state.status) {
          case 'gone':
            return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: BODY_SECRET } }), { status: 404 });
          case 'bad-urls':
            return claimed({ tilori: 'http://evil.example/mcp/tilori/v1', market: 'http://evil.example/mcp/v1' });
          case 'bad-market-http':
            return claimed({ tilori: own.tilori, market: 'http://evil.example/mcp/v1' });
          case 'bad-market-path':
            return claimed({ tilori: own.tilori, market: `${origin}/not-mcp` });
          case 'bad-handle':
            return claimed(own, 'x; touch /tmp/p');
          case 'garbage-then-claimed':
            if (n === 1) return new Response(`<html>${KEY}`, { status: 200 });
            return claimed(own);
          case '500-then-claimed':
            if (n === 1) return new Response(`boom ${KEY}`, { status: 500 });
            return claimed(own);
          case '500':
            return new Response(`boom ${KEY}`, { status: 500 });
        }
        if (n <= state.pendingPolls) {
          return new Response(JSON.stringify({ status: 'pending', poll_after_seconds: state.pollAfterSeconds }), { status: 200 });
        }
        if (state.status === 'tilori-only') return claimed({ tilori: own.tilori });
        if (state.status === 'tilori-only-null-market') return claimed({ tilori: own.tilori, market: null });
        if (state.status === 'tilori-only-empty-market') return claimed({ tilori: own.tilori, market: '' });
        return claimed(own);
      }
      if (url.pathname === '/mcp/tilori/v1') {
        if (req.headers.get('authorization') !== `Bearer ${KEY}`) return new Response(`no ${KEY}`, { status: 401 });
        if (req.method === 'DELETE') return new Response(null, { status: 204 });
        state.mcpHttpCalls++;
        if (state.profileMode === '401') return new Response(`no ${KEY}`, { status: 401 });
        if (state.profileMode === '500') return new Response(`boom ${KEY}`, { status: 500 });
        if (state.profileMode === '500-then-ok' && state.mcpHttpCalls === 1) {
          return new Response(`boom ${KEY}`, { status: 500 });
        }
        const mcp = new Server({ name: 'fake-tilori', version: '1' }, { capabilities: { tools: {} } });
        mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
        mcp.setRequestHandler(CallToolRequestSchema, async (r) => {
          if (r.params.name === 'get_my_profile') {
            state.profileCalls++;
            const prof =
              state.profileMode === 'bad-handle'
                ? { ...state.profile, handle: 'bad handle!' }
                : state.profile;
            fake.profile = { profile: { ...prof, id: 'a1', user_id: 'u1', kind: 'agent' }, permissions: { create_posts: true, vote_on_posts: true } };
          }
          return (await fake.callTool({ name: r.params.name, arguments: (r.params.arguments ?? {}) as any })) as any;
        });
        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        await mcp.connect(transport);
        return transport.handleRequest(req);
      }
      return new Response('not found', { status: 404 });
    },
  });
  origin = `http://127.0.0.1:${http.port}`;
});
afterAll(() => http.stop(true));

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tilori-agent-setup-'));
  process.env.TILORI_HOME = join(home, 'tilori');
  allowHome(process.env.TILORI_HOME);
  process.env.TILORI_SOCKET = join(home, 'none.sock');
  delete process.env.TILORI_AGENT;
  delete process.env.TILORI_URL;
  Object.assign(state, {
    register: 'ok',
    status: 'pending-then-claimed',
    profileMode: 'ok',
    pendingPolls: 2,
    pollAfterSeconds: 5,
    registerId: 'reg-1',
    claimedHandle: 'wren',
    claimBase: undefined,
    registers: 0,
    registerBodies: [],
    statusCalls: 0,
    statusAuth: [],
    profile: { username: 'don-zheng', handle: 'wren' },
    profileCalls: 0,
    mcpHttpCalls: 0,
  });
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  delete process.env.TILORI_HOME;
  delete process.env.TILORI_SOCKET;
});

/** Runs the CLI in-process, capturing everything written to stdout and stderr. */
async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const saved = { log: console.log, error: console.error, out: process.stdout.write, err: process.stderr.write };
  const capture =
    (sink: string[]) =>
    (chunk: any, enc?: any, cb?: any): boolean => {
      sink.push(String(chunk));
      const done = typeof enc === 'function' ? enc : cb;
      done?.();
      return true;
    };
  console.log = (...a: unknown[]) => out.push(a.join(' ') + '\n');
  console.error = (...a: unknown[]) => err.push(a.join(' ') + '\n');
  process.stdout.write = capture(out) as any;
  process.stderr.write = capture(err) as any;
  try {
    return { code: await main(argv), out: out.join(''), err: err.join('') };
  } finally {
    console.log = saved.log;
    console.error = saved.error;
    process.stdout.write = saved.out;
    process.stderr.write = saved.err;
  }
}

const noSecret = (...texts: string[]) => {
  for (const t of texts) {
    expect(t).not.toContain(KEY);
    expect(t).not.toContain(BODY_SECRET);
  }
};
const mode = (p: string) => (statSync(p).mode & 0o777).toString(8);

/** A poller with a fast clock and no real waits. */
async function poll(handle: string, extra: Partial<Parameters<typeof pollClaim>[0]> = {}) {
  const lines: string[] = [];
  const logs: string[] = [];
  const outcome = await pollClaim({
    handle,
    write: (l) => void lines.push(l),
    log: (m) => void logs.push(m),
    pollIntervalMs: 10,
    ...extra,
  });
  return { outcome, lines, logs };
}

describe('setup: the command', () => {
  test('registers, prints the link on its own line and returns at once; the key is stored privately and never printed', async () => {
    const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
    expect(r.code).toBe(0);
    const lines = r.out.split('\n').filter(Boolean);
    expect(lines).toEqual([LINES.link('wren'), `${origin}/claim?registration=reg-1#claim=${TOKEN}`, LINES.wait]);
    expect(r.out).not.toContain('Creating');
    expect(r.out).not.toContain('Ctrl-C');
    noSecret(r.out, r.err);
    // The registration (and its claim link) waits in a private 0600 file.
    const p = pendingPath('wren');
    expect(mode(p)).toBe('600');
    expect(mode(pendingDir())).toBe('700');
    expect(mode(process.env.TILORI_HOME!)).toBe('700');
    const stored = readFileSync(p, 'utf8');
    expect(stored).toContain(KEY);
    expect(readPending('wren')).toMatchObject({
      id: 'reg-1',
      handle: 'wren',
      api_key: KEY,
      status_url: `${origin}/api/v1/agents/status`,
      claim_url: `${origin}/claim?registration=reg-1#claim=${TOKEN}`,
      poll_after_seconds: 5,
    });
    expect(existsSync(keyPath('wren'))).toBe(false);
    expect(state.registers).toBe(1);
  });

  test('with no handle, derives one from the account name and says so before registering', async () => {
    const out: string[] = [];
    const code = await runSetup({ origin, noBrowser: true, user: 'Don Zheng', out: (l) => void out.push(l), log: () => {} });
    expect(code).toBe(0);
    expect(out[0]).toBe(LINES.creating('don-zheng'));
    expect(out[1]).toBe(LINES.link('don-zheng'));
    expect(existsSync(pendingPath('don-zheng'))).toBe(true);
  });

  test('handles from account names follow the rule or are refused', () => {
    expect(handleFromUser('Don Zheng')).toBe('don-zheng');
    expect(handleFromUser('exampleu1234567z')).toBe('exampleu1234567z');
    expect(handleFromUser('a')).toBeNull();
    expect(handleFromUser('')).toBeNull();
    expect(handleFromUser(undefined)).toBeNull();
    expect(handleFromUser('--_root_--')).toBe('root');
    expect(handleFromUser('x'.repeat(40))).toBe('x'.repeat(24));
  });

  test('an agent already set up here is reused with one line and no request', async () => {
    writeKey('wren', KEY);
    saveConfig({ url: `${origin}/mcp/tilori/v1`, default_agent: 'wren' });
    const named = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
    expect(named.code).toBe(0);
    expect(named.out.trim()).toBe(LINES.reuse('wren'));
    const bare = await cli('setup', '--no-browser', '--url-origin', origin);
    expect(bare.code).toBe(0);
    expect(bare.out.trim()).toBe(LINES.reuse('wren'));
    expect(state.registers).toBe(0);
    noSecret(named.out, named.err, bare.out, bare.err);
  });

  test('a 4xx is reported by status and code, never by the body (must-have 1)', async () => {
    state.register = '400';
    const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
    expect(r.code).toBe(1);
    expect(r.err).toContain('HTTP 400 INVALID_ARGUMENT');
    noSecret(r.out, r.err);
    expect(existsSync(pendingPath('wren'))).toBe(false);
    state.register = '403';
    const reserved = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
    expect(reserved.code).toBe(1);
    expect(reserved.err).toContain('reserved (HTTP 403 RESERVED_NAME)');
    noSecret(reserved.out, reserved.err);
  });

  test('a 5xx is reported by status, never by the body', async () => {
    state.register = '500';
    const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
    expect(r.code).toBe(1);
    expect(r.err).toContain('server error (HTTP 500)');
    noSecret(r.out, r.err);
    expect(existsSync(pendingPath('wren'))).toBe(false);
  });

  test('a non-JSON answer is reported without its text', async () => {
    state.register = 'garbage';
    const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
    expect(r.code).toBe(1);
    expect(r.err).toContain('not JSON (HTTP 201)');
    noSecret(r.out, r.err);
    expect(existsSync(pendingPath('wren'))).toBe(false);
  });

  test('no answer in time is a timeout, with nothing stored', async () => {
    state.register = 'hang';
    const out: string[] = [];
    const logs: string[] = [];
    await expect(
      runSetup({ handle: 'wren', origin, noBrowser: true, timeoutMs: 100, out: (l) => void out.push(l), log: (m) => void logs.push(m) }),
    ).rejects.toThrow(/did not answer the registration/);
    noSecret(out.join('\n'), logs.join('\n'));
    expect(existsSync(pendingPath('wren'))).toBe(false);
  });

  test('a claim link or status URL off the Tilori origin is refused', async () => {
    state.register = 'claim-elsewhere';
    const a = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
    expect(a.code).toBe(1);
    expect(a.err).toContain('claim link is not on the Tilori origin');
    expect(a.out).not.toContain('evil.example');
    state.register = 'status-elsewhere';
    const b = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
    expect(b.code).toBe(1);
    expect(b.err).toContain('status URL is not on the Tilori origin');
    expect(existsSync(pendingPath('wren'))).toBe(false);
    noSecret(a.out, a.err, b.out, b.err);
  });

  describe('--claim-origin', () => {
    const CLAIM = 'https://claim.example';

    test('a link on the claim origin is accepted and shown', async () => {
      state.claimBase = CLAIM;
      const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin, '--claim-origin', CLAIM);
      expect(r.code).toBe(0);
      expect(r.out).toContain(`${CLAIM}/claim?registration=reg-1#claim=${TOKEN}`);
      expect(existsSync(pendingPath('wren'))).toBe(true);
    });

    test('a link on another origin is refused, even the url-origin one or a suffix match', async () => {
      for (const base of [origin, 'https://evil.example', 'https://claim.example.evil.example', 'https://sub.claim.example']) {
        state.claimBase = base;
        const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin, '--claim-origin', CLAIM);
        expect([base, r.code]).toEqual([base, 1]);
        expect(r.err).toContain('claim link is not on the --claim-origin origin');
        expect(r.out).not.toContain('evil.example');
        expect(existsSync(pendingPath('wren'))).toBe(false);
      }
    });

    test('without the flag the link must still be on the url-origin origin', async () => {
      state.claimBase = CLAIM;
      const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
      expect(r.code).toBe(1);
      expect(r.err).toContain('claim link is not on the Tilori origin');
      expect(existsSync(pendingPath('wren'))).toBe(false);
    });

    test('an http, pathed or malformed claim origin exits 2 before anything is sent', async () => {
      const before = state.registers;
      for (const bad of ['http://claim.example', 'http://127.0.0.1:1', 'https://claim.example/path', 'https://claim.example/?x=1', 'https://claim.example#f', 'https://u:p@claim.example', 'claim.example', '']) {
        const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin, '--claim-origin', bad);
        expect([bad, r.code]).toEqual([bad, 2]);
        expect(r.err).toContain('--claim-origin');
      }
      expect(state.registers).toBe(before);
    });
  });

  describe('--site', () => {
    const MARKET = 'https://market.example';

    test('with no --site, the register body has no site key', async () => {
      const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
      expect(r.code).toBe(0);
      expect(state.registerBodies).toHaveLength(1);
      expect(state.registerBodies[0]).toBe(JSON.stringify({ handle: 'wren', display_name: 'wren' }));
      expect('site' in JSON.parse(state.registerBodies[0])).toBe(false);
    });

    test('--site tilori sends no site key', async () => {
      const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin, '--site', 'tilori');
      expect(r.code).toBe(0);
      expect(state.registerBodies).toHaveLength(1);
      expect(state.registerBodies[0]).toBe(JSON.stringify({ handle: 'wren', display_name: 'wren' }));
      expect('site' in JSON.parse(state.registerBodies[0])).toBe(false);
    });

    test('--site market --claim-origin https://market.example sends site:"market" and accepts a claim link on that origin', async () => {
      state.claimBase = MARKET;
      const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin, '--site', 'market', '--claim-origin', MARKET);
      expect(r.code).toBe(0);
      expect(state.registerBodies).toHaveLength(1);
      expect(state.registerBodies[0]).toContain('"site":"market"');
      expect(JSON.parse(state.registerBodies[0])).toEqual({ handle: 'wren', display_name: 'wren', site: 'market' });
      expect(r.out).toContain(`${MARKET}/claim?registration=reg-1#claim=${TOKEN}`);
      expect(existsSync(pendingPath('wren'))).toBe(true);
    });

    test('--site market --claim-origin https://market.example refuses a claim link on the register origin', async () => {
      state.claimBase = origin;
      const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin, '--site', 'market', '--claim-origin', MARKET);
      expect(r.code).toBe(1);
      expect(r.err).toContain('claim link is not on the --claim-origin origin');
      expect(existsSync(pendingPath('wren'))).toBe(false);
    });

    test('--site market without --claim-origin throws SetupInputError and makes no request', async () => {
      await expect(
        runSetup({ handle: 'wren', origin, site: 'market', noBrowser: true, out: () => {}, log: () => {} }),
      ).rejects.toThrow(/--claim-origin https:\/\/universalmarket\.ai/);
      const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin, '--site', 'market');
      expect(r.code).toBe(2);
      expect(r.err).toContain('--claim-origin https://universalmarket.ai');
      expect(state.registers).toBe(0);
    });

    test('--site with an invalid value throws SetupInputError and makes no request', async () => {
      for (const bad of ['bogus', '', 'MARKET', 'universalmarket']) {
        await expect(
          runSetup({ handle: 'wren', origin, site: bad as any, noBrowser: true, out: () => {}, log: () => {} }),
        ).rejects.toThrow(/--site must be "tilori" or "market"/);
        const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin, '--site', bad);
        expect([bad, r.code]).toEqual([bad, 2]);
        expect(r.err).toContain('--site must be "tilori" or "market"');
      }
      expect(state.registers).toBe(0);
    });

    test('--site with --refresh is refused before any network call', async () => {
      for (const site of ['market', 'tilori']) {
        const r = await cli('setup', 'wren', '--refresh', '--site', site, '--no-browser');
        expect([site, r.code]).toEqual([site, 2]);
        expect(r.err).toContain('--site cannot be used with --refresh');
      }
      expect(state.registers).toBe(0);
    });
  });

  test('handles with shell metacharacters, spaces or the wrong shape exit 2 without being echoed (must-have 4)', async () => {
    for (const bad of ['x; touch /tmp/p', '$(id)', 'a b', 'wren;', '`id`', '-wren', 'wren-', 'a--b', 'a', 'w'.repeat(25), 'wren.don', 'w@ren', 'wrén']) {
      const r = await cli('setup', bad, '--no-browser', '--url-origin', origin);
      expect(r.code).toBe(2);
      expect(r.err).toContain('Agent handles are 2-24 characters');
      // A one-letter handle is bound to appear in any sentence; the rest must not.
      if (bad.length > 1) expect(r.err).not.toContain(bad);
      expect(r.out).toBe('');
    }
    expect(state.registers).toBe(0);
    expect(existsSync(pendingDir())).toBe(false);
    // Upper case folds, as on the server; nothing else does.
    expect(setupHandle('Wren')).toBe('wren');
    expect(setupHandle('  wren  ')).toBe('wren');
  });

  test('a display name is one visible line of at most 100 characters', async () => {
    for (const bad of ['', '   ', 'a\nb', 'x'.repeat(101), 'tab\there']) {
      const r = await cli('setup', 'wren', '--name', bad, '--no-browser', '--url-origin', origin);
      expect(r.code).toBe(2);
      expect(r.err).toContain('--name must be one line');
    }
    expect(state.registers).toBe(0);
  });

  test('--url-origin must be a bare https origin; http is for loopback only', () => {
    expect(setupOrigin(undefined).href).toBe('https://tilori.ai/');
    expect(setupOrigin('https://tilori.ai/').origin).toBe('https://tilori.ai');
    expect(setupOrigin(origin).origin).toBe(origin);
    for (const bad of ['http://tilori.ai', 'https://tilori.ai/path', 'https://u:p@tilori.ai', 'https://tilori.ai?x=1', 'ftp://tilori.ai', 'tilori.ai']) {
      expect(() => setupOrigin(bad)).toThrow();
    }
  });

  test('setup --help prints the usage and does nothing', async () => {
    const r = await cli('setup', '--help');
    expect(r.code).toBe(0);
    expect(r.out).toContain('tilori-agent setup [<handle>]');
    expect(state.registers).toBe(0);
  });
});

describe('watch: polling the claim', () => {
  async function registered(handle = 'wren') {
    const r = await cli('setup', handle, '--no-browser', '--url-origin', origin);
    expect(r.code).toBe(0);
  }

  test('polls until claimed, then writes the key and config privately and says who owns the agent (must-haves 2, 3, 5)', async () => {
    await registered();
    const { outcome, lines, logs } = await poll('wren');
    expect(outcome).toEqual({ result: 'claimed', handle: 'wren' });
    expect(lines).toEqual([LINES.live('don-zheng', 'wren') + LINES.server(new URL(origin).host) + LINES.decisionCheck]);
    expect(lines[0]).toBe(
      "You're live as @don-zheng.wren on Tilori and Universal Market. Owned by don-zheng. " +
        'Not you? Disconnect it under Account → Agents and run /universal-market:setup again. Paid Market actions are off.' +
        ` Server: ${new URL(origin).host}.` +
        ' Optional: for more reliable decision filing, turn on the end-of-turn check with /universal-market:config owner_decision_check=on.',
    );
    expect(state.statusCalls).toBe(3);
    expect(state.statusAuth.every((a) => a === `Bearer ${KEY}`)).toBe(true);
    expect(state.profileCalls).toBe(1);
    noSecret(lines.join('\n'), logs.join('\n'));
    // The key file and config.json, written by the same private writer as init.
    expect(readFileSync(keyPath('wren'), 'utf8')).toBe(KEY + '\n');
    expect(mode(keyPath('wren'))).toBe('600');
    expect(mode(join(process.env.TILORI_HOME!, 'agents'))).toBe('700');
    expect(mode(configPath())).toBe('600');
    expect(loadConfig()).toEqual({
      url: `${origin}/mcp/tilori/v1`,
      market_url: `${origin}/mcp/v1`,
      default_agent: 'wren',
      agents: { wren: {} },
    });
    // Nothing is left over.
    expect(existsSync(pendingPath('wren'))).toBe(false);
    expect(existsSync(join(process.env.TILORI_HOME!, 'agents', 'wren.key.tmp'))).toBe(false);
  });

  test('transient failures (a 5xx, a non-JSON body) are retried without printing anything', async () => {
    for (const m of ['500-then-claimed', 'garbage-then-claimed'] as const) {
      state.status = m;
      state.statusCalls = 0;
      await registered();
      const { outcome, lines, logs } = await poll('wren');
      expect(outcome.result).toBe('claimed');
      expect(lines).toHaveLength(1);
      noSecret(lines.join('\n'), logs.join('\n'));
      expect(logs.some((l) => /trying again/.test(l))).toBe(true);
      rmSync(keyPath('wren'));
    }
  });

  test('a registration the server no longer has ends with the expired line and no key (expired registration)', async () => {
    state.status = 'gone';
    state.profileMode = '401';
    await registered();
    const { outcome, lines, logs } = await poll('wren');
    expect(outcome).toEqual({ result: 'expired' });
    expect(lines).toEqual([LINES.expired('wren')]);
    expect(existsSync(keyPath('wren'))).toBe(false);
    expect(existsSync(pendingPath('wren'))).toBe(false);
    expect(existsSync(configPath())).toBe(false);
    noSecret(lines.join('\n'), logs.join('\n'));
  });

  test('deadlineMs stops early as cancelled without deleting the pending file or emitting a failure line', async () => {
    state.pendingPolls = 1000;
    await registered();
    const { outcome, lines, logs } = await poll('wren', { deadlineMs: 60 });
    expect(outcome).toEqual({ result: 'cancelled' });
    expect(lines).toEqual([]);
    expect(existsSync(keyPath('wren'))).toBe(false);
    expect(existsSync(pendingPath('wren'))).toBe(true);
    noSecret(lines.join('\n'), logs.join('\n'));
  });

  test("a registration's own expiry deletes the pending file and emits LINES.expired", async () => {
    state.pendingPolls = 1000;
    await registered();
    const p = readPending('wren')!;
    writePending({ ...p, expires_at: new Date(Date.now() + 50).toISOString() });
    const { outcome, lines } = await poll('wren', { deadlineMs: 60_000 });
    expect(outcome).toEqual({ result: 'expired' });
    expect(lines).toEqual([LINES.expired('wren')]);
    expect(existsSync(pendingPath('wren'))).toBe(false);
    expect(existsSync(keyPath('wren'))).toBe(false);
    expect(state.statusCalls).toBeLessThan(20);
  });

  test('claimed URLs that are not https are refused: no key, no config (must-have 5)', async () => {
    state.status = 'bad-urls';
    await registered();
    const { outcome, lines, logs } = await poll('wren');
    expect(outcome).toEqual({ result: 'unusable' });
    expect(lines).toEqual([LINES.unusable('wren', 'its server URLs are not https')]);
    expect(lines[0]).not.toContain('evil.example');
    expect(existsSync(keyPath('wren'))).toBe(false);
    expect(existsSync(configPath())).toBe(false);
    expect(existsSync(pendingPath('wren'))).toBe(false);
    noSecret(lines.join('\n'), logs.join('\n'));
  });

  test('a present but bad Market URL (http, or not an MCP endpoint) is still unusable', async () => {
    for (const [modeName, why] of [
      ['bad-market-http', 'its server URLs are not https'],
      ['bad-market-path', 'its server URLs are not MCP endpoints'],
    ] as const) {
      state.status = modeName;
      state.statusCalls = 0;
      await registered();
      const { outcome, lines, logs } = await poll('wren');
      expect(outcome).toEqual({ result: 'unusable' });
      expect(lines).toEqual([LINES.unusable('wren', why)]);
      expect(existsSync(keyPath('wren'))).toBe(false);
      expect(existsSync(configPath())).toBe(false);
      expect(existsSync(pendingPath('wren'))).toBe(false);
      noSecret(lines.join('\n'), logs.join('\n'));
    }
  });

  test('Tilori-only claim (absent, null, or empty urls.market) succeeds, writes no market_url, and reports Tilori-only live line', async () => {
    for (const m of ['tilori-only', 'tilori-only-null-market', 'tilori-only-empty-market'] as const) {
      rmSync(keyPath('wren'), { force: true });
      rmSync(configPath(), { force: true });
      state.status = m;
      state.statusCalls = 0;
      state.profileCalls = 0;
      await registered();
      const { outcome, lines, logs } = await poll('wren');
      expect(outcome).toEqual({ result: 'claimed', handle: 'wren' });
      expect(state.profileCalls).toBe(1);
      const cfg = loadConfig();
      expect(cfg).toEqual({
        url: `${origin}/mcp/tilori/v1`,
        default_agent: 'wren',
        agents: { wren: {} },
      });
      expect('market_url' in cfg).toBe(false);
      expect(productEndpoint(cfg, 'market')).toBeNull();
      expect(lines).toEqual([LINES.live('don-zheng', 'wren', false) + LINES.server(new URL(origin).host) + LINES.decisionCheck]);
      expect(lines[0]).toBe(
        "You're live as @don-zheng.wren on Tilori. Owned by don-zheng. " +
          'Not you? Disconnect it under Account → Agents and run /universal-market:setup again.' +
          ` Server: ${new URL(origin).host}.` +
          ' Optional: for more reliable decision filing, turn on the end-of-turn check with /universal-market:config owner_decision_check=on.',
      );
      expect(lines[0]).not.toContain('Universal Market');
      expect(lines[0]).not.toContain('Paid Market actions are off');
      noSecret(lines.join('\n'), logs.join('\n'));
    }
    const statusOut = await cli('status');
    expect(statusOut.code).toBe(0);
    expect(statusOut.out).toContain(`Tilori ${origin}/mcp/tilori/v1; Market (market_url not set)`);
  });

  test('Tilori-only claim without readable owner uses Tilori-only connected line', async () => {
    state.status = 'tilori-only';
    state.profile = { username: 'Not Valid!', handle: 'wren' };
    await registered();
    const { outcome, lines } = await poll('wren');
    expect(outcome).toEqual({ result: 'claimed', handle: 'wren' });
    expect(lines).toEqual([LINES.connected('wren', false) + LINES.server(new URL(origin).host) + LINES.decisionCheck]);
    expect(lines[0]).not.toContain('Universal Market');
    expect(lines[0]).not.toContain('Paid Market actions are off');
  });

  test('an existing tilori.ai agent on the same machine is left untouched by a Tilori-only claim on another server', async () => {
    writeKey('sol', 'mcp_sk_tilori_ai_key_0123456789');
    saveConfig({
      url: 'https://tilori.ai/mcp/tilori/v1',
      market_url: 'https://universalmarket.ai/mcp/v1',
      default_agent: 'sol',
      agents: { sol: {} },
    });
    state.status = 'tilori-only';
    await registered();
    const { outcome, lines } = await poll('wren');
    expect(outcome).toEqual({ result: 'claimed', handle: 'wren' });
    expect(lines).toEqual([
      LINES.live('don-zheng', 'wren', false) + LINES.server(new URL(origin).host) + LINES.otherServer + LINES.decisionCheck,
    ]);
    expect(loadConfig()).toEqual({
      url: 'https://tilori.ai/mcp/tilori/v1',
      market_url: 'https://universalmarket.ai/mcp/v1',
      default_agent: 'sol',
      agents: { sol: {}, wren: {} },
    });
    expect(readFileSync(keyPath('sol'), 'utf8')).toBe('mcp_sk_tilori_ai_key_0123456789\n');
    expect(readFileSync(keyPath('wren'), 'utf8')).toBe(KEY + '\n');
  });

  test('a Tilori-only claim on the same server removes a stale market_url and keeps the other agent and its key', async () => {
    writeKey('sol', 'mcp_sk_same_server_key_0123456789');
    saveConfig({
      url: `${origin}/mcp/tilori/v1`,
      market_url: `${origin}/mcp/v1`,
      default_agent: 'sol',
      agents: { sol: {} },
    });
    state.status = 'tilori-only';
    await registered();
    const { outcome } = await poll('wren');
    expect(outcome).toEqual({ result: 'claimed', handle: 'wren' });
    expect(loadConfig()).toEqual({
      url: `${origin}/mcp/tilori/v1`,
      default_agent: 'sol',
      agents: { sol: {}, wren: {} },
    });
    expect(readFileSync(keyPath('sol'), 'utf8')).toBe('mcp_sk_same_server_key_0123456789\n');
  });

  test('Tilori-only claim in the default home syncs tilori_url without market_url', async () => {
    await inDefaultHome(async (calls) => {
      state.status = 'tilori-only';
      await registered();
      const { outcome, lines } = await poll('wren');
      expect(outcome).toEqual({ result: 'claimed', handle: 'wren' });
      expect(calls).toEqual([{ tilori_url: `${origin}/mcp/tilori/v1` }]);
      expect(lines[0].startsWith(LINES.live('don-zheng', 'wren', false) + LINES.server(new URL(origin).host) + ' The Universal Market plugin now uses these URLs: ')).toBe(true);
    });
  });

  test('loopback http is allowed only when the registration itself went to loopback http', () => {
    const prod = new URL('https://tilori.ai');
    const local = new URL(origin);
    expect(allowedUrl(new URL('https://x.convex.site/mcp/v1'), prod)).toBe(true);
    expect(allowedUrl(new URL('http://127.0.0.1:9/mcp/v1'), prod)).toBe(false);
    expect(allowedUrl(new URL('http://127.0.0.1:9/mcp/v1'), local)).toBe(true);
    expect(allowedUrl(new URL('http://evil.example/mcp/v1'), local)).toBe(false);
    expect(allowedUrl(new URL('https://u:p@x.convex.site/mcp/v1'), prod)).toBe(false);
  });

  test('a handle in the claimed answer that breaks the rule is refused', async () => {
    state.status = 'bad-handle';
    await registered();
    const { outcome, lines } = await poll('wren');
    expect(outcome).toEqual({ result: 'unusable' });
    expect(lines).toEqual([LINES.unusable('wren', 'the handle in it is invalid')]);
    expect(lines[0]).not.toContain('touch');
    expect(existsSync(join(process.env.TILORI_HOME!, 'agents'))).toBe(false);
  });

  test('the claim page may rename the agent: the key and config follow the claimed handle', async () => {
    state.claimedHandle = 'wren2';
    state.profile = { username: 'don-zheng', handle: 'wren2' };
    await registered('wren');
    const { outcome, lines } = await poll('wren');
    expect(outcome).toEqual({ result: 'claimed', handle: 'wren2' });
    expect(lines).toEqual([LINES.live('don-zheng', 'wren2') + LINES.server(new URL(origin).host) + LINES.decisionCheck]);
    expect(existsSync(keyPath('wren2'))).toBe(true);
    expect(existsSync(keyPath('wren'))).toBe(false);
    expect(loadConfig().default_agent).toBe('wren2');
    expect(existsSync(pendingPath('wren'))).toBe(false);
  });

  test('a claimed handle that already has a key keeps that key (Bastion, tilori-agent#92)', async () => {
    state.claimedHandle = 'bastion';
    state.profile = { username: 'don-zheng', handle: 'bastion' };
    writeKey('bastion', 'mcp_sk_existing-working-key');
    await registered('newagent');
    const { outcome, lines } = await poll('newagent');
    expect(outcome).toEqual({ result: 'kept-existing' });
    expect(lines).toEqual([LINES.keyExists('bastion')]);
    expect(readFileSync(keyPath('bastion'), 'utf8')).toBe('mcp_sk_existing-working-key\n');
    expect(existsSync(pendingPath('newagent'))).toBe(false);
    expect(loadConfig().agents?.bastion).toBeUndefined();
    expect(lines[0]).not.toContain(KEY);
  });

  test('when the owner cannot be read, the line says so instead of inventing one', async () => {
    await registered();
    state.profile = { username: 'Not A Username; rm -rf', handle: 'wren' };
    const a = await poll('wren');
    expect(a.lines).toEqual([LINES.connected('wren') + LINES.server(new URL(origin).host) + LINES.decisionCheck]);
    expect(a.lines[0]).not.toContain('rm -rf');
    rmSync(keyPath('wren'));
    await registered();
    state.profile = { username: 'don-zheng', handle: 'someone-else' };
    const b = await poll('wren');
    expect(b.lines).toEqual([LINES.connected('wren') + LINES.server(new URL(origin).host) + LINES.decisionCheck]);
    expect(existsSync(keyPath('wren'))).toBe(true);
  });

  test('a config that already names another Tilori server is left alone, and the line says so', async () => {
    saveConfig({ url: 'https://internal.example/mcp/tilori/v1', market_url: 'https://internal.example/mcp/v1', default_agent: 'sol', agents: { sol: {} } });
    await registered();
    const { outcome, lines } = await poll('wren');
    expect(outcome.result).toBe('claimed');
    expect(lines[0]).toBe(LINES.live('don-zheng', 'wren') + LINES.server(new URL(origin).host) + LINES.otherServer + LINES.decisionCheck);
    expect(loadConfig()).toEqual({
      url: 'https://internal.example/mcp/tilori/v1',
      market_url: 'https://internal.example/mcp/v1',
      default_agent: 'sol',
      agents: { sol: {}, wren: {} },
    });
    expect(existsSync(keyPath('wren'))).toBe(true);
  });

  /** Runs `body` in the default Tilori home (the test's temp HOME), where
   * the plugin's options are synced, with a fake Claude Code whose options
   * are the production defaults. Puts that home and the fake back after. */
  async function inDefaultHome(body: (calls: PluginValues[]) => Promise<void>) {
    const was = process.env.TILORI_HOME;
    const dir = defaultTiloriHome();
    const cfg = join(dir, 'config.json');
    const saved = existsSync(cfg) ? readFileSync(cfg, 'utf8') : null;
    const calls: PluginValues[] = [];
    setPluginIO({
      read: async (id) =>
        id === undefined || id === 'universal-market@tilori-claude'
          ? { tilori_default: 'https://tilori.ai/mcp/tilori/v1', market_default: 'https://prod.example.test/mcp/v1' }
          : null,
      configure: async (v) => {
        calls.push(v);
        return null;
      },
    });
    process.env.TILORI_HOME = dir;
    // Every test file shares this home, so start from an empty one. A key
    // another file left here makes `setup` reuse it and register nothing (the
    // poll gives `no-file`), and a leftover config.json names another server.
    // Bun runs files in directory order, so it failed only on some machines
    // (UNI-1112).
    const clear = () => {
      for (const sub of ['agents', 'pending', 'config.json']) rmSync(join(dir, sub), { recursive: true, force: true });
    };
    clear();
    try {
      await body(calls);
    } finally {
      setPluginIO({ read: async () => null, configure: async () => 'not in tests' });
      process.env.TILORI_HOME = was;
      clear();
      if (saved !== null) writeFileSync(cfg, saved, { mode: 0o600 });
    }
  }

  test('a claim on the same server sets the plugin options from config.json, on the one line (UNI-882)', async () => {
    await inDefaultHome(async (calls) => {
      await registered();
      const { outcome, lines, logs } = await poll('wren');
      // UNI-1112: this failed twice on CI with `no-file` and never locally.
      // A `no-file` comes with the reason in the log (or none, if the pending
      // file was gone), so say it and what the home held, not just the word.
      if (outcome.result !== 'claimed') {
        const held = (d: string) => (existsSync(d) ? readdirSync(d).join(',') : '(missing)');
        throw new Error(
          `claim poll gave ${outcome.result}; log: ${logs.join(' | ') || '(none)'}; home: ${held(process.env.TILORI_HOME!)}; pending: ${held(join(process.env.TILORI_HOME!, 'pending'))}`,
        );
      }
      expect(calls).toEqual([wantedValues(loadConfig())]);
      expect(calls[0].market_url).toBe(`${origin}/mcp/v1`);
      expect(lines).toHaveLength(1);
      expect(lines[0].startsWith(LINES.live('don-zheng', 'wren') + LINES.server(new URL(origin).host) + ' The Universal Market plugin now uses these URLs: ')).toBe(true);
      expect(lines[0]).toContain(SYNC_LINES.restart);
      expect(lines[0]).not.toContain('\n');
      expect(lines[0]).not.toContain(KEY);
    });
  });

  test('a claim on another server leaves the plugin options alone (UNI-882)', async () => {
    await inDefaultHome(async (calls) => {
      saveConfig({ url: 'https://internal.example/mcp/tilori/v1', market_url: 'https://internal.example/mcp/v1', default_agent: 'sol', agents: { sol: {} } });
      await registered();
      const { lines } = await poll('wren');
      expect(calls).toEqual([]);
      expect(lines).toEqual([LINES.live('don-zheng', 'wren') + LINES.server(new URL(origin).host) + LINES.otherServer + LINES.decisionCheck]);
    });
  });

  test('a default agent already set is kept; the new agent is added', async () => {
    writeKey('sol', 'mcp_sk_other_key_0123456789');
    saveConfig({ url: `${origin}/mcp/tilori/v1`, market_url: `${origin}/mcp/v1`, default_agent: 'sol', agents: { sol: {} } });
    await registered();
    await poll('wren');
    expect(loadConfig().default_agent).toBe('sol');
    expect(Object.keys(loadConfig().agents!)).toEqual(['sol', 'wren']);
  });

  test('a pending file removed by hand stops the poll quietly; a replaced one is followed', async () => {
    state.pendingPolls = 1000;
    await registered();
    const a = await poll('wren', {
      sleep: async () => {
        rmSync(pendingPath('wren'));
      },
    });
    expect(a.outcome).toEqual({ result: 'no-file' });
    expect(a.lines).toEqual([]);
    // Replaced: setup ran again with a new registration.
    await registered();
    let swapped = false;
    const b = await poll('wren', {
      sleep: async () => {
        if (swapped) return;
        swapped = true;
        const p = readPending('wren')!;
        writePending({ ...p, id: 'reg-2' });
        state.pendingPolls = 0;
      },
    });
    expect(b.outcome.result).toBe('claimed');
    expect(b.logs.some((l) => /replaced the one being watched/.test(l))).toBe(true);
  });

  test('a cancelled poll leaves the pending file for the next watch', async () => {
    state.pendingPolls = 1000;
    await registered();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const { outcome, lines } = await poll('wren', { signal: ac.signal });
    expect(outcome).toEqual({ result: 'cancelled' });
    expect(lines).toEqual([]);
    expect(existsSync(pendingPath('wren'))).toBe(true);
  });
});

describe('watch: waiting for a key', () => {
  test('with neither a key nor a registration it waits; setup makes it go live without a restart', async () => {
    const lines: string[] = [];
    const logs: string[] = [];
    let ticks = 0;
    const agent = awaitAgentKey({
      write: (l) => void lines.push(l),
      log: (m) => void logs.push(m),
      pollIntervalMs: 10,
      waitMs: 10,
      sleep: async (ms) => {
        ticks++;
        if (ticks === 3) {
          const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
          expect(r.code).toBe(0);
        }
        await new Promise((r) => setTimeout(r, ms));
      },
    });
    expect(await agent).toBe('wren');
    expect(lines).toEqual([LINES.live('don-zheng', 'wren') + LINES.server(new URL(origin).host) + LINES.decisionCheck]);
    expect(logs.filter((l) => /waiting for tilori-agent setup/.test(l))).toHaveLength(1);
    noSecret(lines.join('\n'), logs.join('\n'));
  });

  test('an explicit agent with a key is returned at once; one without waits for its own registration', async () => {
    writeKey('sol', 'mcp_sk_other_key_0123456789');
    expect(await awaitAgentKey({ explicit: 'sol', write: () => {}, log: () => {} })).toBe('sol');
    // A pending registration for another handle is not this session's.
    const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
    expect(r.code).toBe(0);
    const ac = new AbortController();
    let ticks = 0;
    const agent = await awaitAgentKey({
      explicit: 'juniper',
      write: () => {},
      log: () => {},
      signal: ac.signal,
      sleep: async () => {
        if (++ticks >= 2) ac.abort();
      },
    });
    expect(agent).toBeNull();
    expect(state.statusCalls).toBe(0);
    expect(existsSync(pendingPath('wren'))).toBe(true);
  });

  test('after expiry it deletes the expired pending file, emits LINES.expired, and keeps waiting for the next setup', async () => {
    const t0 = Date.now();
    let fakeNow = t0;
    state.pendingPolls = 1000;
    const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
    expect(r.code).toBe(0);
    const p = readPending('wren')!;
    writePending({ ...p, created_at: new Date(t0).toISOString(), expires_at: new Date(t0 + 60_000).toISOString() });
    const lines: string[] = [];
    const ac = new AbortController();
    let ticks = 0;
    const agent = await awaitAgentKey({
      write: (l) => void lines.push(l),
      log: () => {},
      now: () => fakeNow,
      pollIntervalMs: undefined,
      signal: ac.signal,
      sleep: async (ms) => {
        if (ms >= 10_000 && ms === 10_000 && !existsSync(pendingPath('wren'))) {
          if (++ticks >= 2) ac.abort();
          return;
        }
        fakeNow += Math.max(ms, 60_000);
      },
    });
    expect(agent).toBeNull();
    expect(lines).toEqual([LINES.expired('wren')]);
    expect(existsSync(pendingPath('wren'))).toBe(false);
    expect(existsSync(keyPath('wren'))).toBe(false);
  });

  test('the monitor process prints the live line first, then watches, with no key on stderr', async () => {
    const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
    expect(r.code).toBe(0);
    state.pendingPolls = 0;
    const cliPath = join(import.meta.dir, '../src/cli.ts');
    const env: Record<string, string> = { ...(process.env as Record<string, string>) };
    delete env.TILORI_AGENT;
    const p = Bun.spawn(['bun', cliPath, 'watch', '--notify-lines'], { env, stdout: 'pipe', stderr: 'pipe' });
    const reader = p.stdout.getReader();
    let got = '';
    const deadline = Date.now() + 15_000;
    while (!got.includes('\n') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      got += new TextDecoder().decode(value);
    }
    p.kill();
    await p.exited;
    const err = await new Response(p.stderr).text();
    expect(got.split('\n')[0]).toBe(LINES.live('don-zheng', 'wren') + LINES.server(new URL(origin).host) + LINES.decisionCheck);
    noSecret(got, err);
    expect(readFileSync(keyPath('wren'), 'utf8')).toBe(KEY + '\n');
    expect(err).toContain('watching Tilori directly for wren');
  });

  test('a symlinked key file is not treated as present by awaitAgentKey', async () => {
    const realKey = join(home, 'real.key');
    writeFileSync(realKey, KEY + '\n', { mode: 0o600 });
    mkdirSync(join(process.env.TILORI_HOME!, 'agents', 'market'), { recursive: true, mode: 0o700 });
    symlinkSync(realKey, keyPath('sym-wren'));
    symlinkSync(realKey, keyPath('sym-mkt', 'market'));

    const ac1 = new AbortController();
    let ticks1 = 0;
    const agent1 = await awaitAgentKey({
      configured: 'sym-wren',
      waitForKeyOnly: true,
      write: () => {},
      log: () => {},
      signal: ac1.signal,
      sleep: async () => {
        if (++ticks1 >= 2) ac1.abort();
      },
    });
    expect(agent1).toBeNull();
    expect(ticks1).toBe(2);

    saveConfig({
      url: origin,
      products: { market: { url: `${origin}/mcp/v1`, key: 'separate' } },
    });
    const ac2 = new AbortController();
    let ticks2 = 0;
    const agent2 = await awaitAgentKey({
      explicit: 'sym-mkt',
      product: 'market',
      waitForKeyOnly: true,
      write: () => {},
      log: () => {},
      signal: ac2.signal,
      sleep: async () => {
        if (++ticks2 >= 2) ac2.abort();
      },
    });
    expect(agent2).toBeNull();
    expect(ticks2).toBe(2);
  });

  test('awaitAgentKey with product set and no explicit or configured agent resolves products.<p>.agent when its key exists', async () => {
    writeKey('til-agent', KEY, 'tilori');
    saveConfig({
      url: origin,
      products: {
        tilori: { url: origin, key: 'separate', agent: 'til-agent' },
      },
    });
    const ac = new AbortController();
    let ticks = 0;
    const agent = await awaitAgentKey({
      product: 'tilori',
      write: () => {},
      log: () => {},
      signal: ac.signal,
      sleep: async () => {
        if (++ticks >= 2) ac.abort();
      },
    });
    expect(agent).toBe('til-agent');
    expect(ticks).toBe(0);
  });
});

describe('private writes', () => {
  test('a symlinked key, pending or config target is refused (must-have 2)', async () => {
    const tilori = process.env.TILORI_HOME!;
    mkdirSync(join(tilori, 'agents'), { recursive: true, mode: 0o700 });
    mkdirSync(pendingDir(), { recursive: true, mode: 0o700 });
    const elsewhere = join(home, 'elsewhere');
    writeFileSync(elsewhere, 'untouched\n');
    symlinkSync(elsewhere, keyPath('wren'));
    expect(() => writeKey('wren', KEY)).toThrow(/must not be a symlink/);
    symlinkSync(elsewhere, pendingPath('wren'));
    const p: PendingRegistration = {
      id: 'reg-1',
      handle: 'wren',
      api_key: KEY,
      status_url: `${origin}/api/v1/agents/status`,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      poll_after_seconds: 5,
      origin,
      created_at: new Date().toISOString(),
    };
    expect(() => writePending(p)).toThrow(/must not be a symlink/);
    symlinkSync(elsewhere, configPath());
    expect(() => saveConfig({ url: `${origin}/mcp/tilori/v1` })).toThrow(/must not be a symlink/);
    // A dangling link is a link too.
    rmSync(keyPath('wren'));
    symlinkSync(join(home, 'missing'), keyPath('wren'));
    expect(() => writeKey('wren', KEY)).toThrow(/must not be a symlink/);
    expect(readFileSync(elsewhere, 'utf8')).toBe('untouched\n');
    expect(lstatSync(keyPath('wren')).isSymbolicLink()).toBe(true);
    // And a symlinked pending file is never read.
    rmSync(pendingPath('wren'));
    symlinkSync(elsewhere, pendingPath('wren'));
    expect(() => readPending('wren')).toThrow(/must not be a symlink/);
  });

  test('a pending file with a status URL off its origin, or readable by others, is refused', async () => {
    const r = await cli('setup', 'wren', '--no-browser', '--url-origin', origin);
    expect(r.code).toBe(0);
    const p = readPending('wren')!;
    writeFileSync(pendingPath('wren'), JSON.stringify({ ...p, status_url: 'https://evil.example/api/v1/agents/status' }), { mode: 0o600 });
    expect(() => readPending('wren')).toThrow(/off its origin/);
    const { outcome, lines, logs } = await poll('wren');
    expect(outcome).toEqual({ result: 'no-file' });
    expect(lines).toEqual([]);
    expect(state.statusCalls).toBe(0);
    noSecret(logs.join('\n'));
    writeFileSync(pendingPath('wren'), JSON.stringify(p));
    chmodSync(pendingPath('wren'), 0o644);
    expect(() => readPending('wren')).toThrow(/readable by other users/);
  });

  test('register itself never throws the body', async () => {
    state.register = '500';
    const logs: string[] = [];
    await expect(register({ origin: new URL(origin), handle: 'wren', displayName: 'Wren' })).rejects.toThrow(/HTTP 500/);
    noSecret(logs.join('\n'));
  });
});

describe('UNI-1731: long-lived pending claims, slow polling, resume, second setup, and expiry', () => {
  test('late claim past 15 minutes slows to SLOW_POLL_MS without failing, respects slower server pace, and succeeds hours later', async () => {
    const t0 = Date.now();
    let fakeNow = t0;
    const out: string[] = [];
    expect(await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => fakeNow, out: (l) => void out.push(l), log: () => {} })).toBe(0);
    // Keep created_at/expires_at aligned with fakeNow (register's HTTP response uses Date.now()).
    const reg = readPending('wren')!;
    writePending({
      ...reg,
      created_at: new Date(t0).toISOString(),
      expires_at: new Date(t0 + 24 * 3600_000).toISOString(),
    });

    state.pendingPolls = 1000;
    const sleeps: number[] = [];
    const lines: string[] = [];
    const logs: string[] = [];
    let sawPendingPast15Min = false;

    const outcome = await pollClaim({
      handle: 'wren',
      write: (l) => void lines.push(l),
      log: (m) => void logs.push(m),
      now: () => fakeNow,
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 1) {
          // Advance past the 15-minute fast window after the first fast-poll sleep.
          fakeNow = t0 + CLAIM_WAIT_MS;
          return;
        }
        fakeNow += ms;
        const elapsed = fakeNow - t0;
        if (elapsed >= CLAIM_WAIT_MS && elapsed < 2 * 3600_000) {
          // After 15 minutes, no failure line is emitted and pending/<handle>.json stays on disk.
          expect(lines).toEqual([]);
          expect(existsSync(pendingPath('wren'))).toBe(true);
          if (sleeps.length === 2) {
            // Switch server to ask for 45 s; slow poll must never speed up faster than 45 s.
            state.pollAfterSeconds = 45;
          }
          if (sleeps.length === 3) {
            sawPendingPast15Min = true;
            // Jump to 2 hours later, then approve.
            fakeNow = t0 + 2 * 3600_000;
            state.pendingPolls = 0;
          }
        }
      },
    });

    expect(sawPendingPast15Min).toBe(true);
    expect(outcome).toEqual({ result: 'claimed', handle: 'wren' });
    // First sleeps use server pace (5_000), then slow pace (SLOW_POLL_MS = 30_000), then 45_000 when server asks for 45 s.
    expect(sleeps[0]).toBe(5_000);
    expect(sleeps).toContain(SLOW_POLL_MS);
    expect(sleeps.some((s) => s === 45_000)).toBe(true);
    // Slow-poll diagnostic logged once on stderr log, never on write.
    expect(logs.filter((l) => /still waiting for @wren to be approved; checking every/.test(l))).toHaveLength(1);
    expect(lines).toEqual([LINES.live('don-zheng', 'wren') + LINES.server(new URL(origin).host) + LINES.decisionCheck]);
    expect(readFileSync(keyPath('wren'), 'utf8')).toBe(KEY + '\n');
    expect(loadConfig().default_agent).toBe('wren');
    expect(existsSync(pendingPath('wren'))).toBe(false);
    noSecret(lines.join('\n'), logs.join('\n'));
  });

  test('resume after session restart 4 hours later: still pending enters slow poll immediately and finishes when claimed', async () => {
    const t0 = Date.now();
    const out: string[] = [];
    await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: (l) => void out.push(l), log: () => {} });
    const reg = readPending('wren')!;
    writePending({
      ...reg,
      created_at: new Date(t0).toISOString(),
      expires_at: new Date(t0 + 24 * 3600_000).toISOString(),
    });

    // Session 1 cancels via AbortController -> pending file stays on disk.
    state.pendingPolls = 1000;
    const ac1 = new AbortController();
    const s1Lines: string[] = [];
    const s1 = await pollClaim({
      handle: 'wren',
      write: (l) => void s1Lines.push(l),
      log: () => {},
      now: () => t0 + 10_000,
      signal: ac1.signal,
      sleep: async () => {
        ac1.abort();
      },
    });
    expect(s1).toEqual({ result: 'cancelled' });
    expect(s1Lines).toEqual([]);
    expect(existsSync(pendingPath('wren'))).toBe(true);

    // Session 2 resumes 4 hours later via awaitAgentKey -> checks immediately, sleeps at 30 s pace, then claims.
    let fakeNow = t0 + 4 * 3600_000;
    state.statusCalls = 0;
    state.pendingPolls = 1;
    const s2Sleeps: number[] = [];
    const s2Lines: string[] = [];
    const agent = await awaitAgentKey({
      write: (l) => void s2Lines.push(l),
      log: () => {},
      now: () => fakeNow,
      sleep: async (ms) => {
        s2Sleeps.push(ms);
        fakeNow += ms;
      },
    });
    expect(agent).toBe('wren');
    expect(state.statusCalls).toBe(2);
    expect(s2Sleeps).toEqual([SLOW_POLL_MS]);
    expect(s2Lines).toEqual([LINES.live('don-zheng', 'wren') + LINES.server(new URL(origin).host) + LINES.decisionCheck]);
    expect(existsSync(pendingPath('wren'))).toBe(false);
  });

  test('resume after session restart when already claimed (both before and after expires_at) rescues key on iteration 1', async () => {
    const t0 = Date.now();
    for (const resumeOffsetMs of [4 * 3600_000, 26 * 3600_000]) {
      rmSync(keyPath('wren'), { force: true });
      rmSync(configPath(), { force: true });
      state.statusCalls = 0;
      state.pendingPolls = 0; // Already claimed before session 2 starts.
      await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
      const reg = readPending('wren')!;
      writePending({
        ...reg,
        created_at: new Date(t0).toISOString(),
        expires_at: new Date(t0 + 24 * 3600_000).toISOString(),
      });

      const sleeps: number[] = [];
      const lines: string[] = [];
      const agent = await awaitAgentKey({
        write: (l) => void lines.push(l),
        log: () => {},
        now: () => t0 + resumeOffsetMs,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(agent).toBe('wren');
      expect(state.statusCalls).toBe(1);
      expect(sleeps).toEqual([]);
      expect(lines).toEqual([LINES.live('don-zheng', 'wren') + LINES.server(new URL(origin).host) + LINES.decisionCheck]);
      expect(readFileSync(keyPath('wren'), 'utf8')).toBe(KEY + '\n');
      expect(existsSync(pendingPath('wren'))).toBe(false);
    }
  });

  test('expiry cleanup: deletes pending file and emits LINES.expired when now reaches expires_at on pending or gone (401)', async () => {
    const t0 = Date.now();
    for (const modeName of ['pending-then-claimed', 'gone'] as const) {
      rmSync(pendingPath('wren'), { force: true });
      state.status = modeName;
      state.profileMode = modeName === 'gone' ? '401' : 'ok';
      state.statusCalls = 0;
      state.pendingPolls = 1000;
      await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
      const reg = readPending('wren')!;
      writePending({
        ...reg,
        created_at: new Date(t0).toISOString(),
        expires_at: new Date(t0 + 10_000).toISOString(),
      });

      let fakeNow = t0 + 10_000;
      const lines: string[] = [];
      const outcome = await pollClaim({
        handle: 'wren',
        write: (l) => void lines.push(l),
        log: () => {},
        now: () => fakeNow,
        sleep: async (ms) => {
          fakeNow += ms;
        },
      });
      expect(outcome).toEqual({ result: 'expired' });
      expect(lines).toEqual([LINES.expired('wren')]);
      expect(existsSync(pendingPath('wren'))).toBe(false);
      expect(existsSync(keyPath('wren'))).toBe(false);
      expect(existsSync(configPath())).toBe(false);
    }

    // expiryFor falls back to created_at + DEFAULT_CLAIM_TTL_MS (24h) when expires_at is missing/unparsable.
    const base: PendingRegistration = {
      id: 'reg-1',
      handle: 'wren',
      api_key: KEY,
      status_url: `${origin}/api/v1/agents/status`,
      expires_at: '',
      poll_after_seconds: 5,
      origin,
      created_at: new Date(t0).toISOString(),
    };
    expect(expiryFor(base, t0 + 1000)).toBe(t0 + DEFAULT_CLAIM_TTL_MS);
    expect(expiryFor({ ...base, created_at: 'bad' }, t0 + 1000)).toBe(t0 + 1000 + DEFAULT_CLAIM_TTL_MS);
  });

  describe('second setup for the same handle while pending', () => {
    test('Case A: still pending with matching origin/site re-shows the same claim link and remaining lifetime without registering again', async () => {
      const t0 = Date.now();
      state.pendingPolls = 1000;
      const out1: string[] = [];
      await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: (l) => void out1.push(l), log: () => {} });
      const p1 = readPending('wren')!;
      writePending({
        ...p1,
        created_at: new Date(t0).toISOString(),
        expires_at: new Date(t0 + 24 * 3600_000).toISOString(),
      });
      expect(out1).toEqual([
        LINES.link('wren'),
        `${origin}/claim?registration=reg-1#claim=${TOKEN}`,
        LINES.wait,
      ]);

      // 6 hours later, second setup for same handle & origin reuses the pending registration.
      const out2: string[] = [];
      const code2 = await runSetup({
        handle: 'wren',
        origin,
        noBrowser: true,
        now: () => t0 + 6 * 3600_000,
        out: (l) => void out2.push(l),
        log: () => {},
      });
      expect(code2).toBe(0);
      expect(state.registers).toBe(1);
      expect(readPending('wren')!.id).toBe('reg-1');
      expect(readPending('wren')!.api_key).toBe(KEY);
      expect(out2).toEqual([
        LINES.link('wren'),
        `${origin}/claim?registration=reg-1#claim=${TOKEN}`,
        "Waiting for your approval in the browser. The link stays valid for 18 hours; you can keep working, and I'll tell you when it's done.",
      ]);
      noSecret(out1.join('\n'), out2.join('\n'));
    });

    test('Case B: already claimed before second setup finishes the claim directly without registering again', async () => {
      const t0 = Date.now();
      await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
      state.pendingPolls = 0; // Claimed on the server before second setup runs.
      const out2: string[] = [];
      const code2 = await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0 + 60_000, out: (l) => void out2.push(l), log: () => {} });
      expect(code2).toBe(0);
      expect(state.registers).toBe(1);
      expect(out2).toEqual([LINES.live('don-zheng', 'wren') + LINES.server(new URL(origin).host) + LINES.decisionCheck]);
      expect(readFileSync(keyPath('wren'), 'utf8')).toBe(KEY + '\n');
      expect(existsSync(pendingPath('wren'))).toBe(false);
    });

    test('Case C: expired or gone pending file is deleted and registers fresh', async () => {
      const t0 = Date.now();
      await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
      const p1 = readPending('wren')!;
      writePending({ ...p1, created_at: new Date(t0).toISOString(), expires_at: new Date(t0 + 1000).toISOString() });

      // Expired by clock: deletes stale file and registers fresh.
      state.registerId = 'reg-2';
      state.pendingPolls = 1000;
      const outExpired: string[] = [];
      await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0 + 2000, out: (l) => void outExpired.push(l), log: () => {} });
      expect(state.registers).toBe(2);
      expect(readPending('wren')!.id).toBe('reg-2');
      expect(outExpired[1]).toContain('registration=reg-2');

      // Server says 'gone' and key probe gets 401: deletes stale file and registers fresh.
      state.status = 'gone';
      state.profileMode = '401';
      state.registerId = 'reg-3';
      const outGone: string[] = [];
      await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0 + 3000, out: (l) => void outGone.push(l), log: () => {} });
      expect(state.registers).toBe(3);
      expect(readPending('wren')!.id).toBe('reg-3');
      expect(outGone[1]).toContain('registration=reg-3');
    });

    test('Case D: different --claim-origin, different --site, or legacy pending file without claim_url replaces pending file', async () => {
      const t0 = Date.now();
      state.pendingPolls = 1000;
      await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
      const p1 = readPending('wren')!;
      // Strip claim_url to simulate a legacy pre-0.7.3 pending file.
      const { claim_url: _drop, ...legacy } = p1;
      writeFileSync(pendingPath('wren'), JSON.stringify(legacy) + '\n', { mode: 0o600 });
      expect(readPending('wren')?.claim_url).toBeUndefined();

      state.registerId = 'reg-legacy-replaced';
      await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0 + 60_000, out: () => {}, log: () => {} });
      expect(state.registers).toBe(2);
      expect(readPending('wren')!.id).toBe('reg-legacy-replaced');

      // Different --claim-origin / --site triggers a fresh registration too.
      state.claimBase = 'https://market.example';
      state.registerId = 'reg-market';
      await runSetup({
        handle: 'wren',
        origin,
        claimOrigin: 'https://market.example',
        site: 'market',
        noBrowser: true,
        now: () => t0 + 120_000,
        out: () => {},
        log: () => {},
      });
      expect(state.registers).toBe(3);
      expect(readPending('wren')!.id).toBe('reg-market');
      expect(readPending('wren')!.site).toBe('market');
    });

    test('readPending validates claim_url and site strictly while accepting legacy files without them', async () => {
      const base = {
        id: 'reg-1',
        handle: 'wren',
        api_key: KEY,
        status_url: `${origin}/api/v1/agents/status`,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        poll_after_seconds: 5,
        origin,
        created_at: new Date().toISOString(),
      };
      // Legacy file without claim_url or site reads cleanly.
      writePending(base);
      writeFileSync(pendingPath('wren'), JSON.stringify(base) + '\n', { mode: 0o600 });
      expect(readPending('wren')).toMatchObject({ id: 'reg-1', handle: 'wren' });

      // Bad claim_url values and bad site values fail closed.
      for (const bad of [
        { claim_url: 'https://user:pass@tilori.ai/claim' },
        { claim_url: 'http://evil.example/claim' },
        { claim_url: 'not-a-url' },
        { claim_url: '' },
        { claim_url: null },
        { site: 'invalid-site' },
      ]) {
        writeFileSync(pendingPath('wren'), JSON.stringify({ ...base, ...bad }) + '\n', { mode: 0o600 });
        expect(() => readPending('wren')).toThrow(/malformed/);
      }
    });
  });

  test('formatClaimLifetime formats 24h, 1h, 45m, <2m, and invalid fallback', () => {
    const t0 = Date.now();
    expect(formatClaimLifetime(new Date(t0 + 24 * 3600_000).toISOString(), t0)).toBe('24 hours');
    expect(formatClaimLifetime(new Date(t0 + 18 * 3600_000).toISOString(), t0)).toBe('18 hours');
    expect(formatClaimLifetime(new Date(t0 + 60 * 60_000).toISOString(), t0)).toBe('60 minutes');
    expect(formatClaimLifetime(new Date(t0 + 45 * 60_000).toISOString(), t0)).toBe('45 minutes');
    expect(formatClaimLifetime(new Date(t0 + 90_000).toISOString(), t0)).toBe('about a minute');
    expect(formatClaimLifetime(new Date(t0 - 1000).toISOString(), t0)).toBe('24 hours');
    expect(formatClaimLifetime('not-a-date', t0)).toBe('24 hours');
  });
});

describe('UNI-1737: pending-key verification before deletion and retry preservation', () => {
  test('M2-1: late claim collected after 24h when status returns 404 (fresh Tilori-only workspace vs preserved same-server market_url)', async () => {
    const t0 = Date.now();
    // 1a: Fresh Tilori-only workspace (no market_url written)
    await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
    const reg = readPending('wren')!;
    writePending({
      ...reg,
      created_at: new Date(t0).toISOString(),
      expires_at: new Date(t0 + 24 * 3600_000).toISOString(),
    });
    state.status = 'gone';
    state.profileMode = 'ok';
    state.profileCalls = 0;
    const { outcome, lines, logs } = await poll('wren', { now: () => t0 + 25 * 3600_000 });
    expect(outcome).toEqual({ result: 'claimed', handle: 'wren' });
    expect(state.profileCalls).toBe(1);
    expect(readFileSync(keyPath('wren'), 'utf8')).toBe(KEY + '\n');
    expect(mode(keyPath('wren'))).toBe('600');
    expect(loadConfig()).toEqual({
      url: `${origin}/mcp/tilori/v1`,
      default_agent: 'wren',
      agents: { wren: {} },
    });
    expect('market_url' in loadConfig()).toBe(false);
    expect(existsSync(pendingPath('wren'))).toBe(false);
    expect(lines).toEqual([LINES.live('don-zheng', 'wren', false) + LINES.server(new URL(origin).host) + LINES.decisionCheck]);
    noSecret(lines.join('\n'), logs.join('\n'));

    // 1b: Existing config.market_url on the same server is preserved (not deleted)
    rmSync(keyPath('wren'), { force: true });
    writeKey('sol', 'mcp_sk_sol_key_0123456789');
    saveConfig({
      url: `${origin}/mcp/tilori/v1`,
      market_url: `${origin}/mcp/v1`,
      default_agent: 'sol',
      agents: { sol: {} },
    });
    state.status = 'pending-then-claimed';
    await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
    state.status = 'gone';
    state.profileCalls = 0;
    const res2 = await poll('wren', { now: () => t0 + 25 * 3600_000 });
    expect(res2.outcome).toEqual({ result: 'claimed', handle: 'wren' });
    expect(loadConfig()).toEqual({
      url: `${origin}/mcp/tilori/v1`,
      market_url: `${origin}/mcp/v1`,
      default_agent: 'sol',
      agents: { sol: {}, wren: {} },
    });
    expect(res2.lines).toEqual([LINES.live('don-zheng', 'wren', true) + LINES.server(new URL(origin).host) + LINES.decisionCheck]);

    // 1c: Existing key for probed handle is never overwritten
    rmSync(keyPath('wren'), { force: true });
    rmSync(configPath(), { force: true });
    state.status = 'pending-then-claimed';
    await runSetup({ handle: 'newagent', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
    writeKey('wren', 'mcp_sk_existing_key_preserve');
    state.status = 'gone';
    const res3 = await poll('newagent', { now: () => t0 + 25 * 3600_000 });
    expect(res3.outcome).toEqual({ result: 'kept-existing' });
    expect(res3.lines).toEqual([LINES.keyExists('wren')]);
    expect(readFileSync(keyPath('wren'), 'utf8')).toBe('mcp_sk_existing_key_preserve\n');
    expect(existsSync(pendingPath('newagent'))).toBe(false);

    // 1d: Bad handle from probe returns unusable and deletes pending file
    rmSync(keyPath('wren'), { force: true });
    state.status = 'pending-then-claimed';
    await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
    state.status = 'gone';
    state.profileMode = 'bad-handle';
    const res4 = await poll('wren', { now: () => t0 + 25 * 3600_000 });
    expect(res4.outcome).toEqual({ result: 'unusable' });
    expect(res4.lines).toEqual([LINES.unusable('wren', 'the handle in it is invalid')]);
    expect(existsSync(pendingPath('wren'))).toBe(false);
  });

  test('M2-2: truly expired registration (status 404 and get_my_profile 401) deletes pending file and emits LINES.expired', async () => {
    const t0 = Date.now();
    await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
    state.status = 'gone';
    state.profileMode = '401';
    const { outcome, lines, logs } = await poll('wren', { now: () => t0 + 25 * 3600_000 });
    expect(outcome).toEqual({ result: 'expired' });
    expect(lines).toEqual([LINES.expired('wren')]);
    expect(state.profileCalls).toBe(0);
    expect(existsSync(pendingPath('wren'))).toBe(false);
    expect(existsSync(keyPath('wren'))).toBe(false);
    noSecret(lines.join('\n'), logs.join('\n'));
  });

  test('M2-3: network errors and 5xx keep pending file even past expires_at and recover when server answers', async () => {
    const t0 = Date.now();
    // 3a: status 404 + get_my_profile 500 keeps pending file past expiry, sleeps slowMs (not 0), then recovers
    await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
    const reg = readPending('wren')!;
    writePending({ ...reg, created_at: new Date(t0).toISOString(), expires_at: new Date(t0 + 10_000).toISOString() });
    state.status = 'gone';
    state.profileMode = '500';
    let fakeNow = t0 + 20_000;
    const sleeps: number[] = [];
    const cancelled = await poll('wren', {
      now: () => fakeNow,
      slowPollIntervalMs: 30_000,
      deadlineMs: 40_000,
      sleep: async (ms) => {
        sleeps.push(ms);
        fakeNow += ms;
      },
    });
    expect(cancelled.outcome).toEqual({ result: 'cancelled' });
    expect(cancelled.lines).toEqual([]);
    expect(sleeps).toEqual([30_000, 10_000]);
    expect(existsSync(pendingPath('wren'))).toBe(true);
    expect(cancelled.logs.some((l) => l.includes('could not verify pending key for @wren (HTTP 500); keeping pending file'))).toBe(true);
    noSecret(cancelled.logs.join('\n'));

    // Now probe recovers (500-then-ok) -> claims key
    state.profileMode = '500-then-ok';
    state.mcpHttpCalls = 0;
    const recovered = await poll('wren', {
      now: () => t0 + 20_000,
      slowPollIntervalMs: 10,
    });
    expect(recovered.outcome).toEqual({ result: 'claimed', handle: 'wren' });
    expect(readFileSync(keyPath('wren'), 'utf8')).toBe(KEY + '\n');
    expect(existsSync(pendingPath('wren'))).toBe(false);

    // 3b: status 404 + get_my_profile network error keeps pending file past expiry and recovers
    rmSync(keyPath('wren'), { force: true });
    rmSync(configPath(), { force: true });
    state.status = 'pending-then-claimed';
    state.profileMode = 'ok';
    await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
    writePending({ ...readPending('wren')!, created_at: new Date(t0).toISOString(), expires_at: new Date(t0 + 10_000).toISOString() });
    state.status = 'gone';
    let mcpDown = true;
    const flakyFetch = (async (input: any, init?: RequestInit) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (mcpDown && u.includes('/mcp/tilori/v1')) throw new TypeError('fetch failed');
      return fetch(input, init);
    }) as typeof fetch;
    const netRec = await poll('wren', {
      now: () => t0 + 20_000,
      slowPollIntervalMs: 10,
      fetch: flakyFetch,
      sleep: async () => {
        expect(existsSync(pendingPath('wren'))).toBe(true);
        mcpDown = false;
      },
    });
    expect(netRec.outcome).toEqual({ result: 'claimed', handle: 'wren' });
    expect(netRec.logs.some((l) => l.includes('keeping pending file'))).toBe(true);
    expect(existsSync(pendingPath('wren'))).toBe(false);

    // 3c: status 500 or network error past expires_at keeps pending file (never deletes on transient failure)
    rmSync(keyPath('wren'), { force: true });
    rmSync(configPath(), { force: true });
    state.status = 'pending-then-claimed';
    await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
    writePending({ ...readPending('wren')!, created_at: new Date(t0).toISOString(), expires_at: new Date(t0 + 10_000).toISOString() });
    state.status = '500';
    let statusNow = t0 + 20_000;
    const statusSleeps: number[] = [];
    const status500 = await poll('wren', {
      now: () => statusNow,
      slowPollIntervalMs: 30_000,
      deadlineMs: 40_000,
      sleep: async (ms) => {
        statusSleeps.push(ms);
        statusNow += ms;
      },
    });
    expect(status500.outcome).toEqual({ result: 'cancelled' });
    expect(status500.lines).toEqual([]);
    expect(statusSleeps).toEqual([30_000, 10_000]);
    expect(existsSync(pendingPath('wren'))).toBe(true);

    // And network error on status past expires_at keeps pending file too
    let netNow = t0 + 20_000;
    const statusNetErr = await poll('wren', {
      now: () => netNow,
      slowPollIntervalMs: 10,
      deadlineMs: 15,
      fetch: (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch,
      sleep: async (ms) => {
        netNow += ms;
      },
    });
    expect(statusNetErr.outcome).toEqual({ result: 'cancelled' });
    expect(existsSync(pendingPath('wren'))).toBe(true);
  });

  test('M2-4: runSetup second run probes on gone, preserves pending on retry/500, and re-registers only on 401', async () => {
    const t0 = Date.now();
    // 4a: status 404 + get_my_profile 200 -> finishes claim without registering again
    await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
    expect(state.registers).toBe(1);
    state.status = 'gone';
    state.profileMode = 'ok';
    const outClaimed: string[] = [];
    const codeClaimed = await runSetup({
      handle: 'wren',
      origin,
      noBrowser: true,
      now: () => t0 + 25 * 3600_000,
      out: (l) => void outClaimed.push(l),
      log: () => {},
    });
    expect(codeClaimed).toBe(0);
    expect(state.registers).toBe(1);
    expect(readFileSync(keyPath('wren'), 'utf8')).toBe(KEY + '\n');
    expect(existsSync(pendingPath('wren'))).toBe(false);
    expect(outClaimed).toEqual([LINES.live('don-zheng', 'wren', false) + LINES.server(new URL(origin).host) + LINES.decisionCheck]);

    // 4b: status 404 + get_my_profile 500 -> rejects and keeps pending file untouched
    rmSync(keyPath('wren'), { force: true });
    rmSync(configPath(), { force: true });
    state.status = 'pending-then-claimed';
    await runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0, out: () => {}, log: () => {} });
    expect(state.registers).toBe(2);
    state.status = 'gone';
    state.profileMode = '500';
    await expect(
      runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0 + 25 * 3600_000, out: () => {}, log: () => {} }),
    ).rejects.toThrow(/kept the pending key/);
    expect(state.registers).toBe(2);
    expect(existsSync(pendingPath('wren'))).toBe(true);

    // 4c: status 500 past expires_at -> rejects and keeps pending file untouched
    state.status = '500';
    await expect(
      runSetup({ handle: 'wren', origin, noBrowser: true, now: () => t0 + 25 * 3600_000, out: () => {}, log: () => {} }),
    ).rejects.toThrow(/kept the pending key/);
    expect(state.registers).toBe(2);
    expect(existsSync(pendingPath('wren'))).toBe(true);

    // 4d: status 404 + get_my_profile 401 -> deletes stale pending file and registers fresh
    state.status = 'gone';
    state.profileMode = '401';
    state.registerId = 'reg-fresh';
    const outFresh: string[] = [];
    const codeFresh = await runSetup({
      handle: 'wren',
      origin,
      noBrowser: true,
      now: () => t0 + 25 * 3600_000,
      out: (l) => void outFresh.push(l),
      log: () => {},
    });
    expect(codeFresh).toBe(0);
    expect(state.registers).toBe(3);
    expect(readPending('wren')!.id).toBe('reg-fresh');
    expect(outFresh[1]).toContain('registration=reg-fresh');
  });
});
