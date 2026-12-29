import { chmodSync, existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { KeyRejected, TiloriAgentClient, ToolRefused, isUnauthorized } from './client.ts';
import {
  MARKET_ENDPOINT_PAIR,
  buildMarketUrl,
  configPath,
  credentialFor,
  loadConfig,
  productEndpoint,
  resolveAgent,
  sameEndpoint,
  saveConfig,
  type ProductCredential,
  type TiloriConfig,
} from './config.ts';
import { assertPrivate, redact } from './keys.ts';
import { syncPluginAfterSave } from './plugin-sync.ts';
import type { WatchProduct } from './types.ts';

export const MARKET_PROBE_TIMEOUT_MS = 5_000;

const OLD_MARKET_URL = new URL(MARKET_ENDPOINT_PAIR.old);
const NEW_MARKET_URL = new URL(MARKET_ENDPOINT_PAIR.new);
const OLD_TILORI_HOST = OLD_MARKET_URL.hostname.replace(/\.$/, '').toLowerCase();
const BACKUP_SUFFIX = '.pre-0.7.6';

/**
 * Returns one fixed warning line when `config`'s active Tilori endpoint
 * (`url` or `products.tilori.url`) is over HTTPS on the legacy Convex host
 * (`healthy-clownfish-904.convex.site`), or null for every other host.
 * Pure and local: makes no network requests and writes nothing to disk.
 */
export function oldTiloriWarning(config: TiloriConfig): string | null {
  let endpoint: URL | null;
  try {
    endpoint = productEndpoint(config, 'tilori');
  } catch {
    return null;
  }
  if (!endpoint || endpoint.protocol !== 'https:') return null;
  if (endpoint.hostname.replace(/\.$/, '').toLowerCase() !== OLD_TILORI_HOST) return null;
  return `Tilori has moved: this setup still uses the old Tilori address (${endpoint.href}). Posts sent there are not kept. Run tilori-agent setup to switch to https://tilori.ai.`;
}

const processAttempt = { attempted: false };

/** Tests only: reset the per-process probe guard between test cases running in one process. */
export function resetMarketMoveForTests(): void {
  processAttempt.attempted = false;
}

export interface MoveMarketOptions {
  /** Agent handle whose Market key is checked (defaults via `resolveAgent`). */
  agent?: string;
  /** Watcher product scope; `'tilori'` skips Market migration without touching Market keys. */
  product?: WatchProduct;
  /** Optional already-loaded config for non-disk fallback when config.json does not exist. */
  config?: TiloriConfig;
  /** Config file path (defaults to `configPath()`). */
  path?: string;
  /** Diagnostic logger (one line on move or failure; silent on no-op). */
  log?: (message: string) => void;
  signal?: AbortSignal;
  /** Short timeout for the probe call in ms (default `MARKET_PROBE_TIMEOUT_MS`). */
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Test seam for per-process once state. */
  once?: { attempted: boolean };
}

export interface MoveMarketResult {
  moved: boolean;
  config: TiloriConfig;
  backupPath?: string;
  synced?: string[];
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Copies `rawBefore` to a private sibling backup (`<cfgPath>.pre-0.7.6`, or
 * `-2`, `-3`, ...), never following symlinks or overwriting an existing file. */
function writeBackup(cfgPath: string, rawBefore: string): string {
  const base = `${cfgPath}${BACKUP_SUFFIX}`;
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    if (pathExists(candidate)) continue;
    try {
      writeFileSync(candidate, rawBefore, { mode: 0o600, flag: 'wx' });
      chmodSync(candidate, 0o600);
      return candidate;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw cause;
    }
  }
}

function isOldMarketRaw(raw: string | undefined): boolean {
  if (!raw) return false;
  try {
    return sameEndpoint(buildMarketUrl(raw), OLD_MARKET_URL);
  } catch {
    return false;
  }
}

function isOldMarketEndpoint(config: TiloriConfig): boolean {
  try {
    const marketUrl = productEndpoint(config, 'market');
    return marketUrl !== null && sameEndpoint(marketUrl, OLD_MARKET_URL);
  } catch {
    return false;
  }
}

function classifyProbeFailure(cause: unknown, timedOut: boolean, aborted: boolean): string {
  if (aborted) return 'aborted';
  if (timedOut) return 'timed out';
  const msg = cause instanceof Error ? cause.message : '';
  if (/redirect/i.test(msg)) return 'redirect refused';
  const status = (cause as { status?: unknown; code?: unknown } | null)?.status ?? (cause as { code?: unknown } | null)?.code;
  if (cause instanceof KeyRejected || isUnauthorized(cause) || status === 401) return 'HTTP 401';
  if (status === 403) return 'HTTP 403';
  if (cause instanceof ToolRefused) return cause.code ? `tool refused ${cause.code}` : 'tool refused';
  if (typeof status === 'number' && Number.isInteger(status) && status < 0) return 'JSON-RPC error';
  if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) {
    return `HTTP ${status}`;
  }
  if ((cause as Error)?.name === 'TimeoutError') return 'timed out';
  return 'network error';
}

/** Wraps `baseFetch` so probe requests can never leave `NEW_MARKET_URL`,
 * never follow redirects, and require HTTP 200 for id-bearing JSON-RPC POSTs. */
export function createProbeFetch(baseFetch: typeof fetch, signal?: AbortSignal): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('Refusing probe request to invalid URL.');
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash || !sameEndpoint(parsed, NEW_MARKET_URL)) {
      throw new Error('Refusing probe request off target endpoint.');
    }
    const sig = signal ? (init?.signal ? AbortSignal.any([init.signal, signal]) : signal) : init?.signal;
    const res = await baseFetch(input, { ...init, redirect: 'manual', signal: sig });
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      const err = new Error(`Redirect (${res.status || 'opaque'}) refused; not followed.`) as Error & { code?: number };
      if (res.status) err.code = res.status;
      throw err;
    }
    // Require HTTP 200 (never 201/202/204) for JSON-RPC requests carrying an id.
    if ((init?.method ?? 'GET').toUpperCase() === 'POST' && res.status >= 200 && res.status < 300 && res.status !== 200) {
      let hasId = false;
      try {
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
        hasId = Boolean(body && typeof body === 'object' && 'id' in body && body.id !== undefined);
      } catch {
        // Ignore unparseable bodies; transport will handle them.
      }
      if (hasId) {
        await res.body?.cancel().catch(() => {});
        const err = new Error(`Unexpected HTTP ${res.status} response from probe.`) as Error & { code?: number };
        err.code = res.status;
        throw err;
      }
    }
    return res;
  }) as typeof fetch;
}

async function probeNewMarket(
  apiKey: string,
  o: Pick<MoveMarketOptions, 'fetch' | 'signal' | 'timeoutMs'>,
): Promise<{ ok: true } | { ok: false; why: string }> {
  const timeoutMs = o.timeoutMs ?? MARKET_PROBE_TIMEOUT_MS;
  const ctl = new AbortController();
  let timedOut = false;
  const onOuterAbort = () => ctl.abort(o.signal?.reason);
  if (o.signal?.aborted) return { ok: false, why: 'aborted' };
  o.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort(new DOMException('Timed out', 'TimeoutError'));
  }, timeoutMs);

  const probeFetch = createProbeFetch(o.fetch ?? fetch, ctl.signal);

  const client = new TiloriAgentClient({ url: NEW_MARKET_URL, apiKey, fetch: probeFetch });
  let onAbortRace: (() => void) | undefined;
  try {
    await Promise.race([
      client.call('get_my_profile', {}, { signal: ctl.signal, timeout: timeoutMs }),
      new Promise<never>((_, reject) => {
        onAbortRace = () => reject(ctl.signal.reason ?? new Error('Probe aborted.'));
        if (ctl.signal.aborted) onAbortRace();
        else ctl.signal.addEventListener('abort', onAbortRace, { once: true });
      }),
    ]);
    return { ok: true };
  } catch (cause) {
    return { ok: false, why: classifyProbeFailure(cause, timedOut, Boolean(o.signal?.aborted)) };
  } finally {
    if (onAbortRace) ctl.signal.removeEventListener('abort', onAbortRace);
    o.signal?.removeEventListener('abort', onOuterAbort);
    clearTimeout(timer);
    await Promise.race([client.close().catch(() => {}), new Promise<void>((r) => setTimeout(r, 50))]);
  }
}

/**
 * When `config.json`'s active Market endpoint is the legacy Convex address,
 * probes `https://universalmarket.ai/mcp/v1` once per process using the
 * running agent's own Market key (`get_my_profile`, no redirects, short
 * timeout). Only on an HTTP 200 JSON-RPC result does it back up `config.json`,
 * atomically rewrite only the Market address (`market_url` or
 * `products.market.url`) to the new address (leaving `trust_server` and Tilori
 * addresses untouched), and sync plugin options in the default home. Any
 * save failure logs one line and leaves `config.json` unchanged so the fixed
 * pair keeps working; if plugin sync throws after saving, `moved: true` is
 * still returned and the log notes both the move and the sync failure.
 */
export async function maybeMoveMarketUrl(opts: MoveMarketOptions = {}): Promise<MoveMarketResult> {
  const cfgPath = opts.path ?? configPath();
  if (opts.product === 'tilori') {
    return { moved: false, config: opts.config ?? (existsSync(cfgPath) ? loadConfig(cfgPath) : {}) };
  }
  if (!existsSync(cfgPath)) {
    return { moved: false, config: opts.config ?? {} };
  }
  const diskConfig = loadConfig(cfgPath);
  if (!isOldMarketEndpoint(diskConfig)) {
    return { moved: false, config: diskConfig };
  }

  const guard = opts.once ?? processAttempt;
  if (guard.attempted) {
    return { moved: false, config: diskConfig };
  }

  const handle = resolveAgent(diskConfig, opts.agent, 'market');
  if (!handle) {
    return { moved: false, config: diskConfig };
  }
  let cred: ProductCredential;
  try {
    cred = credentialFor(diskConfig, 'market', handle);
  } catch {
    return { moved: false, config: diskConfig };
  }

  guard.attempted = true;
  const log = (m: string) => opts.log?.(redact(m, [cred.key]));
  const probed = await probeNewMarket(cred.key, opts);
  if (!probed.ok) {
    log(`could not verify ${NEW_MARKET_URL.href} (${probed.why}); keeping ${OLD_MARKET_URL.href} in config.json`);
    return { moved: false, config: diskConfig };
  }

  let backupPath: string;
  let freshConfig: TiloriConfig;
  try {
    assertPrivate(dirname(cfgPath), true);
    assertPrivate(cfgPath);
    const rawBefore = readFileSync(cfgPath, 'utf8');
    freshConfig = loadConfig(cfgPath);
    if (!isOldMarketEndpoint(freshConfig)) {
      return { moved: false, config: freshConfig };
    }

    backupPath = writeBackup(cfgPath, rawBefore);

    if (isOldMarketRaw(freshConfig.products?.market?.url)) {
      freshConfig.products!.market!.url = NEW_MARKET_URL.href;
    }
    if (isOldMarketRaw(freshConfig.market_url)) {
      freshConfig.market_url = NEW_MARKET_URL.href;
    }
    saveConfig(freshConfig, cfgPath);
  } catch (cause) {
    const why = cause instanceof Error ? cause.message : String(cause);
    log(`could not save moved Market URL to config.json (${why}); keeping ${OLD_MARKET_URL.href}`);
    return { moved: false, config: diskConfig };
  }

  let synced: string[] = [];
  let syncNote = '';
  if (cfgPath === configPath()) {
    try {
      synced = await syncPluginAfterSave(freshConfig);
      if (synced.length) syncNote = `; ${synced.join(' ')}`;
    } catch (cause) {
      const why = cause instanceof Error ? cause.message : String(cause);
      syncNote = `; plugin sync failed (${why})`;
    }
  }
  log(`moved Market URL in config.json to ${NEW_MARKET_URL.href} (backup: ${basename(backupPath)})${syncNote}`);
  return { moved: true, config: freshConfig, backupPath, synced };
}
