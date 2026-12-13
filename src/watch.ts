import { join } from 'node:path';
import { activityDir, stallMinutes } from './activity.ts';
import { TiloriAgentClient } from './client.ts';
import { assertKeyUrl, pauseSeconds, policyConfig, postWakeMinutes, desiredSubscriptions, keyUrl, marketKeyUrl, recorderConfig, reminderSettings, wakeFilterConfig, type TiloriConfig } from './config.ts';
import { NotifyLinesInjector } from './injectors/notify-lines.ts';
import { attachToRouter, probeRouter, socketIdentity, socketPath } from './ipc.ts';
import { ensurePrivateDir, readKey, tiloriHome } from './keys.ts';
import { Router, type RouterAgentConfig } from './router.ts';
import { followConfig } from './settings.ts';
import type { Injector } from './types.ts';
import type { UpdateNotice } from './update-notice.ts';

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

/** The agent's Market lane (UNI-861 S2), or undefined when config.json has
 * no market_url: then nothing connects to Market and the key goes nowhere
 * else. The key goes only to that recorded address (marketKeyUrl). A
 * market_url that can't be used is logged in fixed words and leaves the
 * Tilori lane running. */
export function marketLane(
  config: TiloriConfig,
  handle: string,
  apiKey: string,
  rereadKey: () => string,
  logger?: (m: string) => void,
  explicitUrl?: URL | null,
): RouterAgentConfig['market'] {
  let url: URL | null;
  if (explicitUrl !== undefined) {
    url = explicitUrl ? assertKeyUrl(explicitUrl) : null;
  } else {
    try {
      url = marketKeyUrl(config);
    } catch {
      logger?.(`[${handle}] market_url in config.json is not a usable Market address; no Market wakes`);
      return undefined;
    }
  }
  return url ? { client: new TiloriAgentClient({ url, apiKey, rereadKey, logger }) } : undefined;
}

/** Builds a one-agent router that talks to Tilori directly with the agent's key. */
export function directRouter(opts: NotifyLinesOptions): Router {
  const settings = opts.config.agents?.[opts.agent] ?? {};
  // Checked before the key is read.
  const creds = opts.credentials;
  const url = creds ? assertKeyUrl(creds.url) : keyUrl(opts.config, opts.url);
  if (creds?.marketUrl) assertKeyUrl(creds.marketUrl);
  // A key revoked and replaced is picked up on its first 401.
  const rereadKey = creds ? () => creds.readKey() : () => readKey(opts.agent);
  const apiKey = rereadKey();
  const client = new TiloriAgentClient({ url, apiKey, rereadKey, logger: opts.logger });
  const market = creds
    ? marketLane(opts.config, opts.agent, apiKey, rereadKey, opts.logger, creds.marketUrl ?? null)
    : marketLane(opts.config, opts.agent, apiKey, rereadKey, opts.logger);
  return new Router({
    agents: [
      {
        handle: opts.agent,
        client,
        subscriptions: desiredSubscriptions(settings),
        wakesPerHour: settings.wakes_per_hour,
        directWakesPerHour: settings.direct_wakes_per_hour,
        pauseSeconds: pauseSeconds(settings.pause_seconds),
        postWakeMinutes: postWakeMinutes(settings.post_wake_minutes),
        reminder: reminderSettings(settings),
        stallMinutes: stallMinutes(settings.stall_minutes),
        push: { endpoint: url, apiKey, rereadKey },
        market,
        ...wakeFilterConfig(opts.config, opts.agent),
        // Same as the `router` command (cli.ts): without these, direct mode
        // silently ran builtin with no recorder (Pax, tilori-agent#162).
        ...recorderConfig(opts.config, opts.agent),
        ...policyConfig(opts.config, opts.agent),
      },
    ],
    logger: opts.logger,
    signalDir: signalDir(opts.logger),
    recordingsDir: join(tiloriHome(), 'recordings'),
  });
}

/**
 * Host-neutral wake loop. Attaches to the machine's router when one is
 * running and serves this agent; otherwise runs a one-agent router in this
 * process and switches to a router if one appears.
 */
export async function runWakes(opts: RunWakesOptions): Promise<void> {
  const log = opts.logger ?? (() => {});
  if (opts.exitWithParent) exitWhenOrphaned(log);
  const { injector } = opts;
  const path = socketPath();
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
    const router = directRouter(opts);
    router.register(opts.agent, injector);
    followConfig(router, log, stop.signal);
    log(`watching Tilori directly for ${opts.agent}`);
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
