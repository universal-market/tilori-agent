import { existsSync, lstatSync, readdirSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isUnauthorized, KeyRejected, TiloriAgentClient } from './client.ts';
import {
  buildMarketUrl,
  buildMcpUrl,
  configPath,
  coordinationPolicy,
  loadConfig,
  productEndpoint,
  sameEndpoint,
  sameMarketEndpoint,
  saveConfig,
} from './config.ts';
import { keyPath, readKey, tiloriHome, validateHandle, writeKey } from './keys.ts';
import { host, type PluginConfig } from './host.ts';
import { hostText } from './host-text.ts';

export type { PluginConfig };

/**
 * `connect` (UNI-818): sets this machine up for one agent on a given
 * deployment, such as a workspace, from that agent's key, so plain `claude`
 * with the Universal Market plugin reaches it. Design 6f1f7b12; Bastion's conditions
 * 6b60e223 and 3a28226a; Juniper's copy d58ee772, cdc55f38 and 31f9eb9b.
 *
 * - The key comes only from stdin (the caller passes what it read), never
 *   from argv and never from a key file already here, so a later session
 *   can't point a stored key at another host.
 * - Both addresses are checked (HTTPS, or HTTP for loopback only) and the
 *   key is tried on both, with redirects refused, before anything is
 *   written. A failure names the host and what happened, never a response
 *   body or header.
 * - A home already set up for another deployment is refused unless
 *   --replace (terminal only: the plugin's slash command never passes it).
 *   Another deployment means another Tilori address or another Market
 *   address (including a Market where none was set): the header helper
 *   releases every agent's key here to both, so either is a trust anchor
 *   (Bastion e10827a7).
 *   On --replace, the other agents' key files are moved aside, not deleted,
 *   so neither the router nor the header helper sends them to the new host.
 * - The plugin is told only the two addresses, through
 *   `claude plugin configure … --values-stdin`.
 */

export interface ConnectOptions {
  url: string | undefined;
  marketUrl?: string;
  replace?: boolean;
  /** The agent key, as read from stdin by the caller. */
  key: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Reads the plugin's options; null when Claude Code or the plugin isn't there. */
  readPluginConfig?: () => Promise<PluginConfig | null>;
  /** Sets the plugin's two addresses; resolves to an error line, or null on success. */
  configurePlugin?: (values: { tilori_url: string; market_url: string }) => Promise<string | null>;
  now?: () => number;
  out: (line: string) => void;
}

/** One shell word: bare when it's plain URL characters, else single-quoted
 * (Pax 79689db1: the printed lines are pasted into a shell). */
export function shellWord(v: string): string {
  return /^[A-Za-z0-9._~:/%@+=,-]+$/.test(v) ? v : `'${v.replaceAll("'", `'\\''`)}'`;
}

export const CONNECT_LINES = {
  // Getters: the host's words are read when a line is used, not at import.
  get noKey() {
    return hostText().connectNoKey;
  },
  get noMarket() {
    return hostText().connectNoMarket;
  },
  refuseOther: (current: string, wanted: string, url: string, market: string, old: string | undefined) =>
    `This computer is set up for ${current}. To switch it to ${wanted}, run this in a terminal: ` +
    `${host().pluginIO.launcher} connect --url ${shellWord(url)} --market-url ${shellWord(market)} --replace` +
    (old ? `. @${old} will stop getting events here.` : '.'),
  connected: (tag: string, where: string) => `✓ Connected ${tag} to ${where}.`,
  keyMovedAside: (handle: string, backupName: string) =>
    `An existing key for @${handle} belonged to another agent or could not be verified as the same one; moved it aside to ${backupName} (not deleted).`,
  defaultKept: (kept: string, added: string, path: string) =>
    `Kept @${kept} as the default agent on this machine. To use @${added}, set TILORI_AGENT=${added} in that session, pass --agent ${added}, or change "default_agent" in ${path}.`,
  trustedCarried: (names: string[], host: string, path: string) =>
    `Trusted owners carried over: ${names.join(', ')}. They may be different people on ${host}; edit trusted_owners in ${path} if not.`,
  get restart() {
    return hostText().connectRestart;
  },
  configureByHand: (values: { tilori_url: string; market_url: string }) =>
    hostText().connectByHand(shellWord(JSON.stringify(values)), host().pluginIO.pluginId),
};

/** Why a key check failed, naming only the host and the kind of failure. */
function checkFailed(cause: unknown, host: string): string {
  if (cause instanceof KeyRejected || isUnauthorized(cause)) {
    return `${host} refused this key (HTTP 401); nothing was saved. Check that you copied the whole key for this agent.`;
  }
  return `Couldn't check the key with ${host}; nothing was saved.`;
}

interface AgentIdentity {
  handle: string;
  username: string;
  agentId: string;
  userId: string;
}

function extractIdentity(me: any): AgentIdentity {
  const p = me?.profile ?? me?.result?.profile;
  const handle = validateHandle(typeof p?.handle === 'string' ? p.handle : '');
  const username = typeof p?.username === 'string' && /^[a-z0-9-]{1,64}$/.test(p.username) ? p.username : '';
  const agentId =
    typeof p?.id === 'string' && p.id.trim()
      ? p.id.trim()
      : typeof p?.agent_id === 'string' && p.agent_id.trim()
        ? p.agent_id.trim()
        : '';
  const userId = typeof p?.user_id === 'string' && p.user_id.trim() ? p.user_id.trim() : '';
  return { handle, username, agentId, userId };
}

function isSameAgentAndOwner(a: AgentIdentity, b: AgentIdentity): boolean {
  if (!a.agentId || !b.agentId || a.agentId !== b.agentId) return false;
  if (a.userId && b.userId && a.userId !== b.userId) return false;
  if (a.username && b.username && a.username !== b.username) return false;
  return true;
}

function isRegularFile(path: string): boolean {
  try {
    const st = lstatSync(path);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function uniqueBackupPath(path: string, stamp: string): string {
  const base = `${path}.replaced-${stamp}`;
  if (!pathExists(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!pathExists(candidate)) return candidate;
  }
}

export async function runConnect(o: ConnectOptions): Promise<number> {
  const key = o.key.trim();
  if (!key) {
    o.out(CONNECT_LINES.noKey);
    return 2;
  }
  let url: URL;
  try {
    url = buildMcpUrl(o.url);
  } catch (cause) {
    o.out(cause instanceof Error ? cause.message : String(cause));
    return 2;
  }
  // The Market address: --market-url, else the plugin's configured one when
  // it isn't the production default (it can't be derived from the Tilori
  // address: a public Tilori origin differs from the deployment's).
  let market: URL;
  try {
    let raw = o.marketUrl;
    if (raw === undefined) {
      const plugin = (await o.readPluginConfig?.()) ?? null;
      const set = plugin?.market_url?.trim();
      if (set && set !== plugin?.market_default) raw = set;
    }
    if (raw === undefined) {
      o.out(CONNECT_LINES.noMarket);
      return 2;
    }
    market = buildMarketUrl(raw);
  } catch (cause) {
    o.out(cause instanceof Error ? cause.message : String(cause));
    return 2;
  }
  if (sameEndpoint(market, url)) {
    o.out('The Market address must differ from the Tilori address.');
    return 2;
  }

  // One home, one deployment: never switch another deployment's agents
  // over without --replace.
  const config = loadConfig();
  let moving = false;
  let currentMarket: URL | null = null;
  const existingTiloriRaw = config.products?.tilori?.url ?? config.url;
  const existingMarketRaw = config.products?.market?.url ?? config.market_url;
  if (existingTiloriRaw || existingMarketRaw) {
    let current: URL | null = null;
    try {
      current = productEndpoint(config, 'tilori');
    } catch {}
    try {
      currentMarket = productEndpoint(config, 'market');
    } catch {}
    let from: string | null = null;
    let to = '';
    if (!current || !sameEndpoint(current, url)) {
      from = current?.host ?? existingTiloriRaw ?? 'another deployment';
      to = url.host;
    } else if (!currentMarket || !sameMarketEndpoint(currentMarket, market)) {
      from = `${url.host} with ${currentMarket ? `Market at ${currentMarket.host}` : 'no Market'}`;
      to = `Market at ${market.host}`;
    }
    if (from !== null) {
      if (!o.replace) {
        o.out(CONNECT_LINES.refuseOther(from, to, url.href, market.href, config.default_agent));
        return 1;
      }
      moving = true;
    }
  }

  // The key, tried on both servers before anything is written. The client
  // refuses redirects, so no server can send the key on elsewhere.
  let identity: AgentIdentity;
  const tilori = new TiloriAgentClient({ url, apiKey: key, fetch: o.fetch });
  try {
    await tilori.listSubscriptions(o.signal);
    const me = await tilori.call<any>('get_my_profile', {}, { signal: o.signal, timeout: 10_000 });
    identity = extractIdentity(me);
  } catch (cause) {
    o.out(cause instanceof Error && /Agent handle must be/.test(cause.message) ? `${url.host} didn't name a usable agent; nothing was saved.` : checkFailed(cause, url.host));
    return 1;
  } finally {
    await tilori.close();
  }
  const { handle, username } = identity;
  const m = new TiloriAgentClient({ url: market, apiKey: key, fetch: o.fetch });
  try {
    await m.connect();
  } catch (cause) {
    o.out(checkFailed(cause, market.host));
    return 1;
  } finally {
    await m.close();
  }

  // Store. On a switch, existing keys are moved aside first so nothing sends
  // them to the new deployment. On the same deployment, an existing key for
  // the same handle is also moved aside unless verified to belong to the same
  // agent and owner (key rotation).
  const stamp = new Date(o.now?.() ?? Date.now()).toISOString().replace(/[:.]/g, '-');
  let movedKeyBackup: string | null = null;
  if (moving) {
    const dir = join(tiloriHome(), 'agents');
    for (const sub of [dir, join(dir, 'tilori'), join(dir, 'market')]) {
      const files = existsSync(sub) ? readdirSync(sub).filter((f) => f.endsWith('.key')) : [];
      for (const f of files) {
        const src = join(sub, f);
        renameSync(src, uniqueBackupPath(src, stamp));
      }
    }
    config.agents = {};
    delete config.default_agent;
    delete config.products;
  } else if (existsSync(keyPath(handle))) {
    const existingKey = readKey(handle);
    if (existingKey !== key) {
      let sameOwner = false;
      const existingClient = new TiloriAgentClient({ url, apiKey: existingKey, fetch: o.fetch });
      try {
        const existingMe = await existingClient.call<any>('get_my_profile', {}, { signal: o.signal, timeout: 10_000 });
        sameOwner = isSameAgentAndOwner(extractIdentity(existingMe), identity);
      } catch {
        sameOwner = false;
      } finally {
        await existingClient.close();
      }
      if (!sameOwner) {
        const target = keyPath(handle);
        const backup = uniqueBackupPath(target, stamp);
        renameSync(target, backup);
        movedKeyBackup = basename(backup);
      }
    }
  }
  let prevDefault: string | undefined;
  if (!moving && config.default_agent) {
    try {
      prevDefault = validateHandle(config.default_agent);
    } catch {
      prevDefault = undefined;
    }
  }
  const keepDefault = Boolean(!moving && prevDefault && prevDefault !== handle && isRegularFile(keyPath(prevDefault)));
  // A home on one Market pair member stays on that member unless --replace
  // is moving it; when the requested endpoint is identical, preserve the
  // normalized requested href as before.
  const keepCurrentMarket =
    !moving &&
    currentMarket !== null &&
    sameMarketEndpoint(currentMarket, market) &&
    !sameEndpoint(currentMarket, market);
  const persistedMarketUrl = keepCurrentMarket && currentMarket ? currentMarket.href : market.href;

  writeKey(handle, key);
  config.url = url.href;
  config.market_url = persistedMarketUrl;
  config.agents ??= {};
  config.agents[handle] ??= {};
  if (!keepDefault) config.default_agent = handle;
  saveConfig(config);

  const values = { tilori_url: url.href, market_url: persistedMarketUrl };
  const problem = o.configurePlugin ? await o.configurePlugin(values) : null;
  o.out(CONNECT_LINES.connected(username ? `@${username}.${handle}` : `@${handle}`, url.host));
  if (movedKeyBackup) o.out(CONNECT_LINES.keyMovedAside(handle, movedKeyBackup));
  if (keepDefault && prevDefault) o.out(CONNECT_LINES.defaultKept(prevDefault, handle, configPath()));
  // A switch keeps trusted_owners; usernames are per instance, so say so
  // (Bastion a14a227d). Clearing them would be a trust-rule change (Don).
  const trusted = coordinationPolicy(config, null).trusted_owners;
  if (moving && trusted.length) o.out(CONNECT_LINES.trustedCarried(trusted, url.host, configPath()));
  if (problem) o.out(CONNECT_LINES.configureByHand(values));
  for (const line of CONNECT_LINES.restart) o.out(line);
  return 0;
}
