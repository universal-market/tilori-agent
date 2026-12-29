import { activityDir, stallMinutes } from './activity.ts';
import { TiloriAgentClient } from './client.ts';
import {
  assertKeyUrl,
  credentialFor,
  hasProductsConfig,
  keyUrl,
  marketKeyUrl,
  productEndpoint,
  reminderSettings,
  type ProductCredential,
  type TiloriConfig,
} from './config.ts';
import { NotifyLinesInjector } from './injectors/notify-lines.ts';
import { attachToRouter, probeRouter, socketIdentity, socketPath } from './ipc.ts';
import { ensurePrivateDir } from './keys.ts';
import { maybeMoveMarketUrl, oldTiloriWarning } from './market-move.ts';
import { Router, type RouterAgentConfig } from './router.ts';
import { followConfig, logIgnoredKeys } from './settings.ts';
import type { Injector, WatchProduct } from './types.ts';
import type { UpdateNotice } from './update-notice.ts';

export function parseWatchProduct(raw: string | undefined, source = '--product'): WatchProduct | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'tilori' || raw === 'market') return raw;
  throw new Error(`${source} must be "tilori" or "market".`);
}

export function resolveWatchProduct(
  flagValue: string | undefined,
  env: Record<string, string | undefined> = process.env,
): WatchProduct | undefined {
  if (flagValue !== undefined) return parseWatchProduct(flagValue, '--product');
  const fromEnv = env.TILORI_WATCH_PRODUCT;
  if (fromEnv === undefined || fromEnv === '') return undefined;
  return parseWatchProduct(fromEnv, 'TILORI_WATCH_PRODUCT');
}

export interface RunWakesOptions {
  agent: string;
  config: TiloriConfig;
  url?: string;
  signal?: AbortSignal;
  logger?: (m: string) => void;
  injector: Injector;
  /** How often direct mode checks for a router to attach to (default 15 s). */
  routerCheckMs?: number;
  /** Exit the process when its parent ends (for session-scoped adapters). */
  exitWithParent?: boolean;
  /** Limit this watcher to one product ('tilori' or 'market'). Absent watches both. */
  product?: WatchProduct;
  /** Test seam: HTTP fetch used for one-time Market address verification. */
  fetch?: typeof fetch;
  /**
   * Optional credentials for hosts that keep agent keys in their own store.
   * Only used in direct mode; if a running router serves `agent`, `runWakes`
   * attaches to it and the router uses its own keys.
   */
  credentials?: {
    /** Tilori MCP URL the key is sent to (https, or http only for localhost as keyUrl allows). */
    url: URL;
    /** Returns the agent's current key; called again after a 401 to pick up a replaced key. */
    readKey: () => string;
    /** Market MCP URL, or null/undefined for no Market lane. */
    marketUrl?: URL | null;
  };
}

export interface NotifyLinesOptions {
  agent: string;
  config: TiloriConfig;
  url?: string;
  signal?: AbortSignal;
  logger?: (m: string) => void;
  injector?: Injector;
  /** How often direct mode checks for a router to attach to (default 15 s). */
  routerCheckMs?: number;
  /** Says once when a newer plugin is installed than this session runs. */
  update?: UpdateNotice;
  /** Limit this watcher to one product ('tilori' or 'market'). Absent watches both. */
  product?: WatchProduct;
  /** Test seam: HTTP fetch used for one-time Market address verification. */
  fetch?: typeof fetch;
  /**
   * Optional credentials for hosts that keep agent keys in their own store.
   * Only used in direct mode; if a running router serves `agent`, `runWakes`
   * attaches to it and the router uses its own keys.
   */
  credentials?: RunWakesOptions['credentials'];
}

/** The run directory for `status`'s files when polling directly: created
 * 0700 if missing, and refused (no files written) unless it is a real
 * directory owned by this user with no group or other bits. The router uses
 * the same check, so either may create it first. */
export function signalDir(log: (m: string) => void = () => {}): string | undefined {
  const dir = activityDir();
  try {
    ensurePrivateDir(dir);
    return dir;
  } catch (cause) {
    log(`not writing status files: ${cause instanceof Error ? cause.message : String(cause)}`);
    return undefined;
  }
}

let orphanCheck: ReturnType<typeof setInterval> | null = null;

export function orphanCheckStarted(): boolean {
  return orphanCheck !== null;
}

/** Tests only: clear the orphan check so each test starts without one (it is
 * module state, shared by test files that run in one process). */
export function stopOrphanCheck(): void {
  if (orphanCheck) clearInterval(orphanCheck);
  orphanCheck = null;
}

/** A monitor must not outlive its Claude Code session: exit when re-parented
 * (the session died) so an orphan never keeps long-polls open. Started once;
 * also while `watch` is still waiting for a key or a claim, before any
 * router runs. */
export function exitWhenOrphaned(log: (m: string) => void = () => {}): void {
  if (orphanCheck) return;
  const parent = process.ppid;
  orphanCheck = setInterval(() => {
    if (process.ppid !== parent) {
      log('parent session ended; exiting');
      process.exit(0);
    }
  }, 5_000);
  orphanCheck.unref();
}

/** Both-products watcher requires both products on the same origin with the
 * same key; otherwise exits with a clear message telling the user to run one
 * watcher per product. */
export function assertCombinedWatcherAllowed(tilori: ProductCredential, market: ProductCredential | null): void {
  if (!market) return;
  if (tilori.origin !== market.origin || tilori.keyPath !== market.keyPath || tilori.key !== market.key) {
    throw new Error(
      'Tilori and Universal Market use different origins or keys; run one watcher per product (--product tilori and --product market).',
    );
  }
}

/** The agent's Market lane (UNI-861 S2), or undefined when config.json has
 * no market_url: then nothing connects to Market and the key goes nowhere
 * else. The key goes through `credentialFor` when `products.market` is
 * configured, or `marketKeyUrl` for legacy config. A legacy `market_url`
 * that can't be used is logged in fixed words and leaves the Tilori lane running. */
export function marketLane(
  config: TiloriConfig,
  handle: string,
  apiKey: string,
  rereadKey: () => string,
  logger?: (m: string) => void,
  explicitUrl?: URL | null,
): { client: TiloriAgentClient } | undefined {
  if (explicitUrl !== undefined) {
    const url = explicitUrl ? assertKeyUrl(explicitUrl) : null;
    return url ? { client: new TiloriAgentClient({ url, apiKey, rereadKey, logger }) } : undefined;
  }
  if (config.products?.market?.url !== undefined || config.products?.market?.key !== undefined) {
    const cred = credentialFor(config, 'market', handle);
    return {
      client: new TiloriAgentClient({
        url: cred.url,
        apiKey: cred.key,
        rereadKey: () => credentialFor(config, 'market', handle).key,
        logger,
      }),
    };
  }
  let url: URL | null;
  try {
    url = marketKeyUrl(config);
  } catch {
    logger?.(`[${handle}] market_url in config.json is not a usable Market address; no Market wakes`);
    return undefined;
  }
  return url ? { client: new TiloriAgentClient({ url, apiKey, rereadKey, logger }) } : undefined;
}

function resolveMarketWatchUrl(opts: Pick<NotifyLinesOptions, 'config' | 'credentials'>): URL {
  const creds = opts.credentials;
  const marketUrl = creds ? (creds.marketUrl ? assertKeyUrl(creds.marketUrl) : null) : marketKeyUrl(opts.config);
  if (!marketUrl) {
    throw new Error('Market is not configured ("market_url" is not set in config.json).');
  }
  return marketUrl;
}

/** Builds a one-agent router that talks to Tilori (or Market) directly with the agent's key. */
export function directRouter(opts: NotifyLinesOptions): Router {
  const settings = opts.config.agents?.[opts.agent] ?? {};
  const product = opts.product;
  const creds = opts.credentials;

  if (product === 'market') {
    if (creds) {
      const marketUrl = resolveMarketWatchUrl(opts);
      const rereadKey = () => creds.readKey();
      const apiKey = rereadKey();
      const marketClient = new TiloriAgentClient({ url: marketUrl, apiKey, rereadKey, logger: opts.logger });
      if (opts.logger) logIgnoredKeys(opts.config, [opts.agent], opts.logger);
      return new Router({
        agents: [
          {
            handle: opts.agent,
            client: marketClient,
            stallMinutes: stallMinutes(settings.stall_minutes),
            push: { endpoint: marketUrl, apiKey, rereadKey, lanes: ['market'], pollOnlyOn404: true },
            product: 'market',
          },
        ],
        logger: opts.logger,
        signalDir: signalDir(opts.logger),
      });
    }
    // Checked via credentialFor before any key is sent.
    const cred = credentialFor(opts.config, 'market', opts.agent);
    const rereadKey = () => credentialFor(opts.config, 'market', opts.agent).key;
    const marketClient = new TiloriAgentClient({ url: cred.url, apiKey: cred.key, rereadKey, logger: opts.logger });
    if (opts.logger) logIgnoredKeys(opts.config, [opts.agent], opts.logger);
    return new Router({
      agents: [
        {
          handle: opts.agent,
          client: marketClient,
          stallMinutes: stallMinutes(settings.stall_minutes),
          push: { endpoint: cred.url, apiKey: cred.key, rereadKey, lanes: ['market'], pollOnlyOn404: true },
          product: 'market',
        },
      ],
      logger: opts.logger,
      signalDir: signalDir(opts.logger),
    });
  }

  if (creds) {
    const url = assertKeyUrl(creds.url);
    if (product === undefined && creds.marketUrl) assertKeyUrl(creds.marketUrl);
    const rereadKey = () => creds.readKey();
    const apiKey = rereadKey();
    const client = new TiloriAgentClient({ url, apiKey, rereadKey, logger: opts.logger });
    const market =
      product === 'tilori'
        ? undefined
        : marketLane(opts.config, opts.agent, apiKey, rereadKey, opts.logger, creds.marketUrl ?? null);
    if (opts.logger) logIgnoredKeys(opts.config, [opts.agent], opts.logger);
    return new Router({
      agents: [
        {
          handle: opts.agent,
          client,
          reminder: reminderSettings(settings),
          stallMinutes: stallMinutes(settings.stall_minutes),
          push: { endpoint: url, apiKey, rereadKey, ...(product ? { lanes: [product] } : {}) },
          market,
          ...(product ? { product } : {}),
        },
      ],
      logger: opts.logger,
      signalDir: signalDir(opts.logger),
    });
  }

  // Checked before any key is read (preserves --url / TILORI_URL refusal order).
  keyUrl(opts.config, opts.url);
  const tilori = credentialFor(opts.config, 'tilori', opts.agent);
  const rereadTilori = () => credentialFor(opts.config, 'tilori', opts.agent).key;
  const client = new TiloriAgentClient({ url: tilori.url, apiKey: tilori.key, rereadKey: rereadTilori, logger: opts.logger });

  let market: { client: TiloriAgentClient } | undefined;
  if (product !== 'tilori') {
    if (!hasProductsConfig(opts.config)) {
      market = marketLane(opts.config, opts.agent, tilori.key, rereadTilori, opts.logger);
    } else {
      let hasValidMarket = false;
      try {
        hasValidMarket = productEndpoint(opts.config, 'market') !== null;
      } catch {
        opts.logger?.(`[${opts.agent}] market_url in config.json is not a usable Market address; no Market wakes`);
      }
      if (hasValidMarket) {
        const marketCred = credentialFor(opts.config, 'market', opts.agent);
        assertCombinedWatcherAllowed(tilori, marketCred);
        const rereadMarket = () => credentialFor(opts.config, 'market', opts.agent).key;
        market = {
          client: new TiloriAgentClient({ url: marketCred.url, apiKey: marketCred.key, rereadKey: rereadMarket, logger: opts.logger }),
        };
      }
    }
  }
  if (opts.logger) logIgnoredKeys(opts.config, [opts.agent], opts.logger);
  return new Router({
    agents: [
      {
        handle: opts.agent,
        client,
        reminder: reminderSettings(settings),
        stallMinutes: stallMinutes(settings.stall_minutes),
        push: { endpoint: tilori.url, apiKey: tilori.key, rereadKey: rereadTilori, ...(product ? { lanes: [product] } : {}) },
        market,
        ...(product ? { product } : {}),
      },
    ],
    logger: opts.logger,
    signalDir: signalDir(opts.logger),
  });
}

/** Checks `watch --exec` / direct-watcher credentials and combined-watcher
 * constraints before any Market move probe or router startup. */
export function assertDirectWatchConfig(
  config: TiloriConfig,
  agent: string,
  product?: WatchProduct,
  explicitUrl?: string,
): void {
  if (product === 'market') {
    credentialFor(config, 'market', agent);
    return;
  }
  keyUrl(config, explicitUrl);
  const tilori = credentialFor(config, 'tilori', agent);
  if (product === undefined && hasProductsConfig(config)) {
    let mUrl: URL | null = null;
    try {
      mUrl = productEndpoint(config, 'market');
    } catch {
      // Malformed legacy market_url is logged in directRouter.
    }
    if (mUrl) {
      assertCombinedWatcherAllowed(tilori, credentialFor(config, 'market', agent));
    }
  }
}

/**
 * Host-neutral wake loop. Attaches to the machine's router when one is
 * running and serves this agent; otherwise runs a one-agent router in this
 * process and switches to a router if one appears.
 */
export async function runWakes(opts: RunWakesOptions): Promise<void> {
  const log = opts.logger ?? (() => {});
  let config = opts.config;
  if (opts.product === 'market') {
    if (opts.credentials) resolveMarketWatchUrl(opts);
    else credentialFor(config, 'market', opts.agent);
  } else if (!opts.credentials && opts.product === undefined && hasProductsConfig(config)) {
    let mUrl: URL | null = null;
    try {
      mUrl = productEndpoint(config, 'market');
    } catch {
      // Malformed legacy market_url is logged in directRouter.
    }
    if (mUrl && productEndpoint(config, 'tilori')) {
      assertCombinedWatcherAllowed(
        credentialFor(config, 'tilori', opts.agent),
        credentialFor(config, 'market', opts.agent),
      );
    }
  }
  if (!opts.credentials && opts.product !== 'tilori') {
    const moved = await maybeMoveMarketUrl({
      agent: opts.agent,
      product: opts.product,
      config,
      log,
      signal: opts.signal,
      fetch: opts.fetch,
    });
    if (moved.moved) config = moved.config;
  }
  const oldTilori = oldTiloriWarning(config);
  if (oldTilori) log(oldTilori);
  if (opts.exitWithParent) exitWhenOrphaned(log);
  const { injector } = opts;
  const path = socketPath(opts.product);
  // A router that refused this agent (it doesn't serve it) is not retried
  // until the socket is replaced.
  let refused: string | null = null;
  const usable = async () => {
    const id = socketIdentity(path);
    return id !== null && id !== refused && (await probeRouter(path));
  };

  while (!opts.signal?.aborted) {
    if (await usable()) {
      try {
        await attachToRouter(opts.agent, injector, path, () => log(`attached to router for ${opts.agent}`), opts.signal);
        if (opts.signal?.aborted) return;
        log('router connection closed; reconnecting');
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      } catch (cause) {
        if (opts.signal?.aborted) return;
        const msg = cause instanceof Error ? cause.message : String(cause);
        if (/refused/i.test(msg)) refused = socketIdentity(path);
        log(`router unavailable (${msg}); running directly`);
      }
    }
    if (opts.signal?.aborted) return;

    // Direct mode, until a router that serves this agent appears. Stopping
    // lets an in-flight handoff finish and acknowledge first, so the switch
    // does not wake the session twice for one batch.
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const router = directRouter({ ...opts, config });
    router.register(opts.agent, injector);
    followConfig(router, log, stop.signal);
    log(`watching ${opts.product === 'market' ? 'Universal Market' : 'Tilori'} directly for ${opts.agent}`);
    const check = setInterval(async () => {
      if (!stop.signal.aborted && (await usable())) {
        log('a router appeared; switching to it');
        stop.abort();
      }
    }, opts.routerCheckMs ?? (Number(process.env.TILORI_ROUTER_CHECK_MS) || 15_000));
    try {
      await router.run(stop.signal);
    } finally {
      clearInterval(check);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * `tilori-agent watch --notify-lines`: the Claude Code monitor entry point.
 * Prints one fixed wake line per wake on stdout and nothing else (logs go to
 * stderr). Attaches to the machine's router when one is running and serves
 * this agent; otherwise runs a one-agent router in this process.
 */
export async function runNotifyLines(opts: NotifyLinesOptions): Promise<void> {
  const log = opts.logger ?? (() => {});
  const injector =
    opts.injector ??
    new NotifyLinesInjector(process.stdout, () => {
      // stdout closed: the session that read our lines is gone. Exit without
      // acknowledging, so the held batch is re-served to the next session.
      log('stdout closed; exiting');
      process.exit(0);
    }, opts.update);
  return runWakes({ ...opts, injector, exitWithParent: true });
}
