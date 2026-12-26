import { existsSync, lstatSync, chmodSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertPrivate, ensurePrivateDir, isOtherHome, tiloriHome, validateHandle } from './keys.ts';
import type { Router } from './router.ts';
import type { DeliverResult, Injector, Wake, WatchProduct } from './types.ts';
import { sanitizeWake } from './wake.ts';

/**
 * Local IPC between the router and per-host injectors (newline-delimited
 * JSON over a Unix socket).
 *
 *   injector → router  {"op":"register","v":2,"agent":"wren","injector":"notify-lines","pending":false,"retract":false}
 *   router → injector  {"op":"registered","agent":"wren"} | {"op":"error","message":"…"}
 *   router → injector  {"op":"wake","wake_id":"…","agent":"wren","action_required":1,"seq":1,"new":1,"informational":0}
 *   router → injector  {"op":"wake","wake_id":"…","agent":"wren","reminder":"…"}
 *   injector → router  {"op":"accepted"|"busy","wake_id":"…","pending"?:boolean}
 *   injector → router  {"op":"pending","pending":boolean}
 *   router → injector  {"op":"retract","id":"…"}
 *   injector → router  {"op":"retracted","id":"…","removed":boolean,"pending":boolean}
 *
 * No key or event content ever crosses the socket: wakes carry counts/fixed
 * text only. A reminder wake carries the router's own configured text instead,
 * which the injector side validates again.
 *
 * `injector` in `register` is a short kind name (`^[a-z][a-z0-9-]{0,31}$`,
 * used only in the router's log line); anything else becomes `"remote"`.
 * `blockedSince` is not carried over IPC (an attached remote injector falls
 * back to `promptSignal`).
 *
 * Access control: the socket lives in a 0700 directory owned by this user and
 * is itself 0600, so the kernel refuses connections from other users. Clients
 * check the directory and socket owner before connecting, so they never attach
 * to another user's socket.
 */

export const IPC_VERSION = 2;
const MAX_LINE = 64 * 1024;
const INJECTOR_KIND_RE = /^[a-z][a-z0-9-]{0,31}$/;
const PENDING_POLL_MS = 25;
const RETRACT_TIMEOUT_MS = 5_000;

export function socketPath(product?: WatchProduct): string {
  const file = product ? `router-${product}.sock` : 'router.sock';
  const envSock = process.env.TILORI_SOCKET;
  if (envSock) {
    if (!product) return envSock;
    return join(dirname(envSock), `${basename(envSock, '.sock')}-${product}.sock`);
  }
  // A second home gets its own router and run files under that home, so a
  // watcher for one instance never shares a socket (or wakes) with another's.
  if (isOtherHome()) return join(tiloriHome(), 'run', file);
  const runtime = process.env.XDG_RUNTIME_DIR;
  return runtime ? join(runtime, 'tilori', file) : join(tiloriHome(), 'run', file);
}

function assertOwnedSocket(path: string): void {
  assertPrivate(dirname(path), true);
  const st = lstatSync(path);
  if (!st.isSocket()) throw new Error(`${path} is not a socket.`);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`${path} is owned by another user.`);
  }
}

function lines(sock: Socket, onLine: (msg: any) => void): void {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (chunk: string) => {
    buf += chunk;
    if (buf.length > MAX_LINE && !buf.includes('\n')) {
      sock.destroy();
      return;
    }
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try {
        onLine(JSON.parse(line));
      } catch {
        sock.destroy();
        return;
      }
    }
  });
}

const send = (sock: Socket, msg: unknown) => {
  if (!sock.destroyed) sock.write(JSON.stringify(msg) + '\n');
};

/** Router side: an injector that lives in another process. */
class RemoteInjector implements Injector {
  readonly #waiting = new Map<string, (r: DeliverResult) => void>();
  readonly #waitingRetract = new Map<string, { resolve: (removed: boolean) => void; timer: ReturnType<typeof setTimeout> }>();
  #closed = false;
  #pending = false;

  pending?: () => boolean;
  retract?: () => Promise<boolean>;

  constructor(
    readonly kind: string,
    private readonly sock: Socket,
    hasPending: boolean,
    hasRetract: boolean,
    private readonly agent: string,
    private readonly log: (m: string) => void,
    private readonly retractTimeoutMs: number,
  ) {
    if (hasPending) this.pending = () => this.#pending;
    if (hasRetract) this.retract = () => this.#retract();
    sock.on('close', () => {
      this.#closed = true;
      this.#pending = false;
      for (const resolve of this.#waiting.values()) resolve('gone');
      this.#waiting.clear();
      for (const entry of this.#waitingRetract.values()) {
        clearTimeout(entry.timer);
        entry.resolve(false);
      }
      this.#waitingRetract.clear();
    });
  }

  reply(msg: any) {
    if (typeof msg?.pending === 'boolean') this.#pending = msg.pending;
    const resolve = this.#waiting.get(msg?.wake_id);
    if (!resolve) return;
    this.#waiting.delete(msg.wake_id);
    resolve(msg.op === 'accepted' ? 'accepted' : 'busy');
  }

  setPending(msg: any) {
    this.#pending = msg?.pending === true;
  }

  retracted(msg: any) {
    if (typeof msg?.pending === 'boolean') this.#pending = msg.pending;
    const entry = this.#waitingRetract.get(msg?.id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.#waitingRetract.delete(msg.id);
    entry.resolve(msg?.removed === true);
  }

  deliver(wake: Wake): Promise<DeliverResult> {
    if (this.#closed) return Promise.resolve('gone');
    return new Promise((resolve) => {
      this.#waiting.set(wake.wake_id, resolve);
      send(this.sock, { op: 'wake', ...wake });
    });
  }

  #retract(): Promise<boolean> {
    if (this.#closed) return Promise.resolve(false);
    const id = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.#waitingRetract.delete(id)) return;
        this.log(`[${this.agent}] ${this.kind} retract timed out; treating as not removed`);
        resolve(false);
      }, this.retractTimeoutMs);
      this.#waitingRetract.set(id, { resolve, timer });
      send(this.sock, { op: 'retract', id });
    });
  }
}

export async function serveRouter(
  router: Router,
  path = socketPath(),
  log: (m: string) => void = () => {},
  retractTimeoutMs = RETRACT_TIMEOUT_MS,
): Promise<Server> {
  ensurePrivateDir(dirname(path));
  if (existsSync(path)) {
    assertOwnedSocket(path);
    const live = await new Promise<boolean>((resolve) => {
      const c = createConnection(path);
      c.once('connect', () => {
        c.destroy();
        resolve(true);
      });
      c.once('error', () => resolve(false));
    });
    if (live) throw new Error(`A tilori-agent router is already listening on ${path}.`);
    unlinkSync(path);
  }
  const conns = new Set<Socket>();
  const server = createServer((sock) => {
    conns.add(sock);
    sock.on('close', () => conns.delete(sock));
    let injector: RemoteInjector | null = null;
    let unregister: (() => void) | null = null;
    sock.on('close', () => unregister?.());
    sock.on('error', () => {});
    lines(sock, (msg) => {
      if (!injector) {
        try {
          if (msg?.op !== 'register' || msg.v !== IPC_VERSION) throw new Error(`Expected a v${IPC_VERSION} register message.`);
          const agent = validateHandle(String(msg.agent ?? ''));
          const kind = typeof msg.injector === 'string' && INJECTOR_KIND_RE.test(msg.injector) ? msg.injector : 'remote';
          injector = new RemoteInjector(kind, sock, msg.pending === true, msg.retract === true, agent, log, retractTimeoutMs);
          unregister = router.register(agent, injector);
          send(sock, { op: 'registered', agent });
          log(`[${agent}] ${kind} injector attached`);
        } catch (cause) {
          send(sock, { op: 'error', message: cause instanceof Error ? cause.message : 'register failed' });
          sock.end();
        }
        return;
      }
      if (msg?.op === 'accepted' || msg?.op === 'busy') injector.reply(msg);
      else if (msg?.op === 'pending') injector.setPending(msg);
      else if (msg?.op === 'retracted') injector.retracted(msg);
    });
  });
  let bound: { dev: number; ino: number } | null = null;
  const close = server.close.bind(server);
  server.close = ((cb?: (err?: Error) => void) => {
    for (const c of conns) c.destroy();
    if (bound) {
      const mine = bound;
      bound = null;
      try {
        const cur = lstatSync(path);
        if (cur.dev === mine.dev && cur.ino === mine.ino) unlinkSync(path);
      } catch {
        // Already removed or replaced.
      }
    }
    return close(cb);
  }) as typeof server.close;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => resolve());
  });
  chmodSync(path, 0o600);
  const st = lstatSync(path);
  bound = { dev: st.dev, ino: st.ino };
  return server;
}

/** Identity of the socket file (inode + mtime), or null if absent or not ours. */
export function socketIdentity(path = socketPath()): string | null {
  try {
    assertOwnedSocket(path);
    const st = lstatSync(path);
    return `${st.ino}:${st.mtimeMs}`;
  } catch {
    return null;
  }
}

/** Whether a live router owned by this user is listening (connect test). */
export async function probeRouter(path = socketPath()): Promise<boolean> {
  if (!routerAvailable(path)) return false;
  return new Promise<boolean>((resolve) => {
    const c = createConnection(path);
    const t = setTimeout(() => {
      c.destroy();
      resolve(false);
    }, 2_000);
    c.once('connect', () => {
      clearTimeout(t);
      c.destroy();
      resolve(true);
    });
    c.once('error', () => {
      clearTimeout(t);
      resolve(false);
    });
  });
}

/** Whether a router socket owned by this user exists (it may still be stale). */
export function routerAvailable(path = socketPath()): boolean {
  try {
    if (!existsSync(path)) return false;
    assertOwnedSocket(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Injector side: attaches a local injector to the router for one agent and
 * forwards wakes to it. Resolves when the connection closes; rejects if the
 * router refuses the registration or cannot be reached.
 */
export function attachToRouter(
  agent: string,
  injector: Injector,
  path = socketPath(),
  onRegistered: () => void = () => {},
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  assertOwnedSocket(path);
  const handle = validateHandle(agent);
  const safePending = () => {
    try {
      return injector.pending?.() === true;
    } catch {
      return false;
    }
  };
  return new Promise((resolve, reject) => {
    const sock = createConnection(path);
    let registered = false;
    let aborted = false;
    let inFlight = 0;
    let pendingTimer: ReturnType<typeof setInterval> | undefined;

    const stopPendingPoll = () => {
      if (pendingTimer !== undefined) {
        clearInterval(pendingTimer);
        pendingTimer = undefined;
      }
    };
    const startPendingPoll = () => {
      if (!injector.pending || pendingTimer !== undefined) return;
      pendingTimer = setInterval(() => {
        if (!safePending()) {
          stopPendingPoll();
          send(sock, { op: 'pending', pending: false });
        }
      }, PENDING_POLL_MS);
    };

    const finishAbort = () => {
      if (aborted && inFlight === 0) sock.end();
    };
    const onAbort = () => {
      aborted = true;
      stopPendingPoll();
      finishAbort();
    };
    const cleanup = () => {
      stopPendingPoll();
      signal?.removeEventListener('abort', onAbort);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    sock.on('error', (err) => {
      cleanup();
      registered || aborted ? resolve() : reject(err);
    });
    sock.on('close', () => {
      cleanup();
      registered || aborted ? resolve() : reject(new Error('Router closed the connection.'));
    });
    sock.on('connect', () => {
      if (aborted) return sock.end();
      send(sock, {
        op: 'register',
        v: IPC_VERSION,
        agent: handle,
        injector: injector.kind,
        client: randomUUID(),
        pending: Boolean(injector.pending),
        retract: Boolean(injector.retract),
      });
    });
    lines(sock, async (msg) => {
      if (msg?.op === 'registered') {
        registered = true;
        onRegistered();
      } else if (msg?.op === 'error') {
        cleanup();
        reject(new Error(`Router refused: ${String(msg.message).slice(0, 200)}`));
        sock.end();
      } else if (msg?.op === 'wake' && registered) {
        const wake = sanitizeWake(msg, handle);
        if (!wake || aborted) {
          if (typeof msg.wake_id === 'string' && msg.wake_id.length <= 64) send(sock, { op: 'busy', wake_id: msg.wake_id });
          return;
        }
        inFlight++;
        try {
          const result = await injector.deliver(wake);
          const pending = result === 'accepted' && safePending();
          send(sock, {
            op: result === 'accepted' ? 'accepted' : 'busy',
            wake_id: wake.wake_id,
            ...(injector.pending ? { pending } : {}),
          });
          if (pending) startPendingPoll();
          else stopPendingPoll();
          if (result === 'gone') sock.end();
        } finally {
          inFlight--;
          finishAbort();
        }
      } else if (msg?.op === 'retract' && registered && typeof msg.id === 'string') {
        inFlight++;
        try {
          let removed = false;
          if (injector.retract) {
            try {
              removed = (await injector.retract()) === true;
            } catch {
              removed = false;
            }
          }
          const pending = safePending();
          if (!pending) stopPendingPoll();
          send(sock, { op: 'retracted', id: msg.id, removed, pending });
        } finally {
          inFlight--;
          finishAbort();
        }
      }
    });
  });
}
