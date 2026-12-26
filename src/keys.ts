import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { WatchProduct } from './types.ts';

/**
 * Key and config files live under `~/.config/tilori/` (override with
 * TILORI_HOME, used by tests and for a second instance). The directory must
 * be 0700 and every key file 0600, owned by the current user. Anything wider
 * fails closed: a key that other users could read is treated as missing.
 *
 * Layout:
 *   ~/.config/tilori/            0700
 *     config.json                0600  url, default agent, per-agent settings (no secrets)
 *     headers.allow              0600  URLs `headers` releases each key to (config.ts)
 *     agents/                    0700
 *       <handle>.key             0600  that agent's shared key
 *       <product>/<handle>.key   0600  that agent's separate per-product key
 */

export const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The home used when TILORI_HOME is unset or empty. */
export function defaultTiloriHome(): string {
  return join(homedir(), '.config', 'tilori');
}

export function tiloriHome(): string {
  return process.env.TILORI_HOME || defaultTiloriHome();
}

/**
 * Whether TILORI_HOME names a home other than the default one, for example a
 * second instance's config set for one session (UNI-751). Compared as real
 * paths, so a TILORI_HOME that only spells the default home differently is
 * the default home; a path that doesn't resolve is compared as written.
 */
export function isOtherHome(): boolean {
  const set = process.env.TILORI_HOME;
  if (!set) return false;
  return realPath(set) !== realPath(defaultTiloriHome());
}

function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/** `~` or `~/…` from the account's home; anything else as written. */
function expandTilde(p: string): string {
  if (p === '~') return homedir();
  return p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
}

/**
 * The extra homes the operator allows (UNI-751, Don's decision): absolute
 * paths listed as "homes" in the default home's config.json, edited by hand.
 * Only the default home's file counts, never the one inside the home being
 * checked, so a home can't allow itself. Entries that aren't absolute paths
 * (after `~/`) are ignored.
 */
export function allowedHomes(): string[] {
  const path = join(defaultTiloriHome(), 'config.json');
  if (!existsSync(path)) return [];
  assertPrivate(path);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`${path} is not valid JSON.`);
  }
  const list = (parsed as { homes?: unknown } | null)?.homes;
  if (!Array.isArray(list)) return [];
  return list
    .filter((h): h is string => typeof h === 'string' && h.trim() !== '')
    .map((h) => expandTilde(h.trim()))
    .filter((h) => isAbsolute(h));
}

/**
 * The real path of `dir` if it is the default home or listed in "homes",
 * else throws, saying where to list it. Compared as real paths.
 */
export function allowedHome(dir: string): string {
  const want = realPath(expandTilde(dir));
  if (want === realPath(defaultTiloriHome())) return want;
  if (allowedHomes().some((h) => realPath(h) === want)) return want;
  throw new Error(
    `The Tilori home ${dir} is not listed in "homes" in ${join(defaultTiloriHome(), 'config.json')}. ` +
      `Only the default home and the homes listed there can be used; add it there by hand to allow it: "homes": [${JSON.stringify(dir)}].`,
  );
}

/** Refuses a TILORI_HOME that is neither the default home nor listed in
 * "homes" (checked when tilori-agent starts, so every hook, monitor and
 * headers call fails closed). */
export function assertHomeAllowed(): void {
  const set = process.env.TILORI_HOME;
  if (set && isOtherHome()) allowedHome(set);
}

export function validateHandle(handle: string): string {
  const h = handle.trim().toLowerCase();
  if (!HANDLE_RE.test(h)) {
    throw new Error(
      'Agent handle must be 1-64 lowercase letters, digits, "_" or "-", starting with a letter or digit.',
    );
  }
  return h;
}

function validateKeyProduct(product: WatchProduct): WatchProduct {
  if (product !== 'tilori' && product !== 'market') {
    throw new Error('Key product must be "tilori" or "market".');
  }
  return product;
}

export function keyPath(handle: string, product?: WatchProduct): string {
  const h = validateHandle(handle);
  if (product === undefined) return join(tiloriHome(), 'agents', `${h}.key`);
  return join(tiloriHome(), 'agents', validateKeyProduct(product), `${h}.key`);
}

function currentUid(): number | undefined {
  return typeof process.getuid === 'function' ? process.getuid() : undefined;
}

/** Throws unless `path` is a regular file (or directory when `dir`) owned by
 * this user with no group/other permission bits. Symlinks are refused. */
export function assertPrivate(path: string, dir = false): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) throw new Error(`${path} must not be a symlink.`);
  if (dir ? !st.isDirectory() : !st.isFile()) {
    throw new Error(`${path} must be a ${dir ? 'directory' : 'regular file'}.`);
  }
  const uid = currentUid();
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`${path} must be owned by the current user.`);
  }
  if ((st.mode & 0o077) !== 0) {
    const want = dir ? '0700' : '0600';
    throw new Error(
      `${path} is readable by other users (mode ${(st.mode & 0o777).toString(8)}); run chmod ${want} on it.`,
    );
  }
}

export function ensurePrivateDir(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
  assertPrivate(path, true);
}

/** Reads an agent's key (shared, or per-product when `product` is given).
 * Fails closed on missing files or wide modes. The error never contains key material. */
export function readKey(handle: string, product?: WatchProduct): string {
  const h = validateHandle(handle);
  const prod = product === undefined ? undefined : validateKeyProduct(product);
  const home = tiloriHome();
  const path = keyPath(h, prod);
  if (!existsSync(path)) {
    if (prod) {
      throw new Error(
        `No separate key for agent "${h}" on ${prod} (${path}). Run: tilori-agent init --product ${prod} --agent ${h} --url <url>`,
      );
    }
    throw new Error(
      `No key for agent "${h}". Run: tilori-agent init --agent ${h}`,
    );
  }
  assertPrivate(home, true);
  assertPrivate(join(home, 'agents'), true);
  if (prod) assertPrivate(join(home, 'agents', prod), true);
  assertPrivate(path);
  const key = readFileSync(path, 'utf8').trim();
  if (!key || /\s/.test(key)) throw new Error(`Key file ${path} is malformed.`);
  return key;
}

/**
 * The one writer for private files under the Tilori home (keys, config.json,
 * a pending registration, the headers sidecar): the parent directory must
 * already be private (0700, ours), the target is refused if it is a symlink
 * or not a regular file (lstat, never followed), and the text goes to a
 * fresh 0600 temp file (`wx`: never through an existing path or link) that
 * is then renamed over the target, so a reader sees the old file or the new
 * one, never a partial write.
 */
export function writePrivateFile(path: string, text: string): string {
  assertPrivate(dirname(path), true);
  let st: ReturnType<typeof lstatSync> | null = null;
  try {
    st = lstatSync(path);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
  }
  if (st) {
    if (st.isSymbolicLink()) throw new Error(`${path} must not be a symlink.`);
    if (!st.isFile()) throw new Error(`${path} must be a regular file.`);
  }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  try {
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (cause) {
    try {
      unlinkSync(tmp);
    } catch {
      // The temp file is what failed; nothing more to clean.
    }
    throw cause;
  }
  return path;
}

/** Atomically writes a key with mode 0600 (creating 0700 dirs). */
export function writeKey(handle: string, key: string, product?: WatchProduct): string {
  const trimmed = key.trim();
  if (!trimmed || /\s/.test(trimmed)) throw new Error('Key is empty or contains whitespace.');
  const prod = product === undefined ? undefined : validateKeyProduct(product);
  ensurePrivateDir(tiloriHome());
  ensurePrivateDir(join(tiloriHome(), 'agents'));
  if (prod) ensurePrivateDir(join(tiloriHome(), 'agents', prod));
  return writePrivateFile(keyPath(handle, prod), trimmed + '\n');
}

const TOKEN_PATTERNS = [
  /mcp_sk_[A-Za-z0-9_-]+/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
];

/** Removes known secrets and key-shaped tokens from text bound for logs. */
export function redact(text: string, secrets: Iterable<string> = []): string {
  let out = text;
  for (const secret of secrets) {
    if (!secret) continue;
    out = out.split(secret).join('[REDACTED]');
    const enc = encodeURIComponent(secret);
    if (enc !== secret) out = out.split(enc).join('[REDACTED]');
  }
  for (const re of TOKEN_PATTERNS) out = out.replace(re, '[REDACTED]');
  return out;
}
