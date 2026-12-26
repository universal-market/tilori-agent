import './setup.ts';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createConnection, createServer } from 'node:net';
import { NotifyLinesInjector } from '../src/injectors/notify-lines.ts';
import { attachToRouter, IPC_VERSION, probeRouter, routerAvailable, serveRouter } from '../src/ipc.ts';
import { Router } from '../src/router.ts';
import type { DeliverResult, Injector, Wake } from '../src/types.ts';
import { wakeText } from '../src/wake.ts';
import { FakeTilori, until } from './fake-tilori.ts';

let dir: string;
beforeEach(() => {
  // Short path: Unix socket paths are limited to ~108 bytes.
  dir = mkdtempSync(join(tmpdir(), 'ta-'));
  chmodSync(dir, 0o700);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function routerWith(fake: FakeTilori) {
  return new Router({
    agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options() }],
    retryMs: 10,
  });
}

describe('router socket', () => {
  test('IPC_VERSION is 2', () => {
    expect(IPC_VERSION).toBe(2);
  });

  test('a wake that fails validation is answered busy, not left unanswered', async () => {
    const sock = join(dir, 'f.sock');
    const replies: any[] = [];
    const server = createServer((c) => {
      let buf = '';
      c.on('data', (d) => {
        buf += d;
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const msg = JSON.parse(buf.slice(0, i));
          buf = buf.slice(i + 1);
          if (msg.op === 'register') {
            c.write(`${JSON.stringify({ op: 'registered' })}\n`);
            // Usable wake_id, invalid wake payload (no action_required/reminder/push).
            c.write(`${JSON.stringify({ op: 'wake', wake_id: 'w-1', agent: 'wren' })}\n`);
          } else replies.push(msg);
        }
      });
    });
    await new Promise<void>((r) => server.listen(sock, r));
    chmodSync(sock, 0o600);
    const out = new PassThrough();
    let lines = '';
    out.on('data', (c) => (lines += c));
    const attached = attachToRouter('wren', new NotifyLinesInjector(out), sock);
    try {
      await until(() => replies.length === 1);
      expect(replies[0]).toEqual({ op: 'busy', wake_id: 'w-1' });
      expect(lines).toBe('');
    } finally {
      server.close();
      attached.catch(() => {});
    }
  });

  test('monitor attaches and receives the fixed wake line', async () => {
    const fake = new FakeTilori();
    const router = routerWith(fake);
    const sock = join(dir, 'r.sock');
    const server = await serveRouter(router, sock);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    expect(routerAvailable(sock)).toBe(true);
    const ac = new AbortController();
    const running = router.run(ac.signal);

    const out = new PassThrough();
    let lines = '';
    out.on('data', (c) => (lines += c));
    let registered = false;
    const attached = attachToRouter('wren', new NotifyLinesInjector(out), sock, () => (registered = true));
    await until(() => registered && fake.gateway.open === 1);
    fake.gateway.emitWake({ seq: 1, action_required: 2, new: 2, informational: 0 });
    await until(() => lines.includes('\n'));
    expect(lines.trim().split('\n')).toEqual(['Universal Market: 2 items need you. Call check_notifications on Tilori and on Universal Market.']);

    ac.abort();
    server.close();
    await running;
    await attached.catch(() => {});
  });

  test('pending() and retract() work across IPC for host injectors', async () => {
    const fake = new FakeTilori();
    const router = routerWith(fake);
    const sock = join(dir, 'r.sock');
    const server = await serveRouter(router, sock);
    const ac = new AbortController();
    const running = router.run(ac.signal);

    const queued: string[] = [];
    let retractedCount = 0;
    const hostInjector: Injector = {
      kind: 'queued-host',
      async deliver(wake: Wake): Promise<DeliverResult> {
        queued.push(wakeText(wake));
        return 'accepted';
      },
      pending: () => queued.length > 0,
      async retract(): Promise<boolean> {
        if (!queued.length) return false;
        queued.pop();
        retractedCount++;
        return true;
      },
    };

    let registered = false;
    const attached = attachToRouter('wren', hostInjector, sock, () => (registered = true));
    await until(() => registered && fake.gateway.open === 1);

    // 1. First frame queues one prompt.
    fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
    await until(() => queued.length === 1);
    expect(queued).toEqual(['Universal Market: 1 item needs you. Call check_notifications on Tilori and on Universal Market.']);

    // 2. Second frame while pending() replaces via retract + deliver so only one stays queued.
    fake.gateway.emitWake({ seq: 2, action_required: 3, new: 3, informational: 0 });
    await until(() => retractedCount === 1 && queued.length === 1 && queued[0]!.includes('3 items'));
    expect(queued).toEqual(['Universal Market: 3 items need you. Call check_notifications on Tilori and on Universal Market.']);

    // 3. Retract removes the unrun prompt over IPC.
    fake.gateway.emitWake({ seq: 2, action_required: 0, new: 0, informational: 0, retracted: 1 });
    await until(() => retractedCount === 2 && queued.length === 0);

    // 4. Subsequent frame queues, then completes running (pending becomes false), retract after run does nothing.
    fake.gateway.emitWake({ seq: 3, action_required: 1, new: 1, informational: 0 });
    await until(() => queued.length === 1);
    queued.pop(); // host started running it
    await new Promise((r) => setTimeout(r, 60)); // allow IPC pending poll to report pending: false
    fake.gateway.emitWake({ seq: 3, action_required: 0, new: 0, informational: 0, retracted: 1 });
    await new Promise((r) => setTimeout(r, 50));
    expect(retractedCount).toBe(2);

    ac.abort();
    server.close();
    await running;
    await attached.catch(() => {});
  });

  test('router refuses unknown agents and malformed registrations', async () => {
    const router = routerWith(new FakeTilori());
    const sock = join(dir, 'r.sock');
    const server = await serveRouter(router, sock);
    await expect(attachToRouter('stranger', new NotifyLinesInjector(new PassThrough()), sock)).rejects.toThrow(
      /does not serve/,
    );
    const reply = await new Promise<string>((resolve) => {
      const c = createConnection(sock);
      let buf = '';
      c.on('data', (d) => (buf += d));
      c.on('close', () => resolve(buf));
      c.on('connect', () => c.write(JSON.stringify({ op: 'register', v: IPC_VERSION + 9, agent: 'wren' }) + '\n'));
    });
    expect(reply).toContain('"op":"error"');
    server.close();
  });

  test('refuses to start twice on the same socket, and replaces a stale one', async () => {
    const sock = join(dir, 'r.sock');
    const a = await serveRouter(routerWith(new FakeTilori()), sock);
    await expect(serveRouter(routerWith(new FakeTilori()), sock)).rejects.toThrow(/already listening/);
    await new Promise<void>((r) => a.close(() => r()));
    const b = await serveRouter(routerWith(new FakeTilori()), sock);
    b.close();
  });

  test('closing a first router after a second bound the same path leaves the second socket intact', async () => {
    const sock = join(dir, 'r.sock');
    const a = await serveRouter(routerWith(new FakeTilori()), sock);
    await new Promise<void>((r) => a.close(() => r()));
    const b = await serveRouter(routerWith(new FakeTilori()), sock);
    try {
      await new Promise<void>((r) => a.close(() => r()));
      expect(existsSync(sock)).toBe(true);
      expect(await probeRouter(sock)).toBe(true);
    } finally {
      await new Promise<void>((r) => b.close(() => r()));
    }
  });

  test('retract timeout logs one line, treats as not removed, and lets flush loop deliver a later wake', async () => {
    const fake = new FakeTilori();
    const logs: string[] = [];
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options() }],
      logger: (m) => logs.push(m),
      retryMs: 10,
    });
    const sock = join(dir, 'r.sock');
    const server = await serveRouter(router, sock, (m) => logs.push(m), 50);
    const ac = new AbortController();
    const running = router.run(ac.signal);

    const received: any[] = [];
    let registered = false;
    const sockClient = createConnection(sock);
    let buf = '';
    sockClient.setEncoding('utf8');
    sockClient.on('connect', () => {
      sockClient.write(
        JSON.stringify({ op: 'register', v: IPC_VERSION, agent: 'wren', injector: 'hang', pending: true, retract: true }) + '\n',
      );
    });
    sockClient.on('data', (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (msg.op === 'registered') {
          registered = true;
        } else if (msg.op === 'wake') {
          received.push(msg);
          sockClient.write(JSON.stringify({ op: 'accepted', wake_id: msg.wake_id, pending: true }) + '\n');
        } else if (msg.op === 'retract') {
          // Never answer retract.
        }
      }
    });

    try {
      await until(() => registered && fake.gateway.open === 1);
      fake.gateway.emitWake({ seq: 1, action_required: 1, new: 1, informational: 0 });
      await until(() => received.length === 1);

      fake.gateway.emitWake({ seq: 1, action_required: 0, new: 0, informational: 0, retracted: 1 });
      await until(() => logs.some((l) => l.includes('retract timed out')));
      expect(logs.filter((l) => l.includes('retract timed out'))).toHaveLength(1);

      fake.gateway.emitWake({ seq: 2, action_required: 2, new: 2, informational: 0 });
      await until(() => received.length === 2);
      expect(received[1].action_required).toBe(2);
    } finally {
      sockClient.destroy();
      ac.abort();
      server.close();
      await running;
    }
  });

  test('clients refuse a socket directory other users can enter', () => {
    chmodSync(dir, 0o755);
    expect(routerAvailable(join(dir, 'r.sock'))).toBe(false);
    expect(() => attachToRouter('wren', new NotifyLinesInjector(new PassThrough()), join(dir, 'r.sock'))).toThrow();
  });
});
