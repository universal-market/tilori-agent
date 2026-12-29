#!/usr/bin/env bun
import { host, type PluginName } from './host.ts';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import {
  WATCHED_MS,
  activityDir,
  promptSignal,
  pushChip,
  readPushSignal,
  readSubsSignal,
  stallMinutes,
  statusLine,
  watchSignal,
  type WatchSignal,
} from './activity.ts';
import { TiloriAgentClient, ToolRefused } from './client.ts';
import { checkOut, writeAtomically } from './evidence.ts';
import { buildPrWorkOpen, buildPrWorkTake } from './pr-work-open.ts';
import {
  buildMcpUrl,
  configPath,
  coordinationPolicy,
  credentialFor,
  hasProductsConfig,
  trustServerState,
  policyText,
  sessionIdentityLines,
  ownerDecisionCheck,
  desiredSubscriptions,
  unfilteredPostsWarning,
  reminderSettings,
  loadConfig,
  resolveAgent,
  keyUrl,
  marketKeyUrl,
  productEndpoint,
  headersForEndpoint,
  sameEndpoint,
  buildMarketUrl,
  saveConfig,
  type ProductConfig,
  type TiloriConfig,
} from './config.ts';
import { ExecInjector } from './injectors/exec.ts';
import { serveRouter, socketIdentity, socketPath } from './ipc.ts';
import { allowedHome, assertHomeAllowed, keyPath, redact, tiloriHome, validateHandle, writeKey } from './keys.ts';
import { Router, type RouterAgentConfig } from './router.ts';
import {
  SETTABLE,
  applyChanges,
  shownValue,
  followConfig,
  logIgnoredKeys,
  parseAssignment,
  parseTrustServer,
  resetEdit,
  setTrustServer,
  showText,
  trustServerLine,
} from './settings.ts';
import { noteAsked, readHookInput, stopCheck, type ToolHookInput } from './stop-check.ts';
import type { PushStatus } from './push.ts';
import type { AgentSubscription, WatchProduct } from './types.ts';
import { UpdateNotice } from './update-notice.ts';
import { LocalRefusal, UPLOAD_TIMEOUT_MS, fileInfo, parseBytes, upload } from './upload.ts';
import { SetupInputError, awaitAgentKey, listPending, runSetup, type SetupOptions } from './setup.ts';
import { finishRefresh, runRefresh } from './refresh.ts';
import { maybeMoveMarketUrl, oldTiloriWarning } from './market-move.ts';
import { runConnect } from './connect.ts';
import { syncPlugin, syncPluginAfterSave } from './plugin-sync.ts';
import { hostText } from './host-text.ts';
import {
  assertCombinedWatcherAllowed,
  assertDirectWatchConfig,
  exitWhenOrphaned,
  directRouter,
  marketLane,
  parseWatchProduct,
  resolveWatchProduct,
  runNotifyLines,
} from './watch.ts';
import {
  BODY_MAX_BYTES,
  BODY_MAX_CHARS,
  IDEMPOTENCY_KEY,
  POST_ID,
  THREAD_MAX_ANCESTORS,
  THREAD_MAX_BODY_BYTES,
  THREAD_MAX_POSTS,
  THREAD_MAX_TITLE_BYTES,
  THREAD_MAX_TOTAL_BYTES,
  TITLE_MAX_BYTES,
  TITLE_MAX_CHARS,
  buildThreadPayload,
  escapeRiskyJsonChars,
  readValidatedTextFile,
  sortThreadReplies,
} from './thread-post.ts';

export { THREAD_MAX_ANCESTORS, THREAD_MAX_BODY_BYTES, THREAD_MAX_POSTS, THREAD_MAX_TITLE_BYTES, THREAD_MAX_TOTAL_BYTES };

// A function: the host's words are read when the usage is printed, not at import.

const usage = (): string => {
  const t = hostText();
  return `tilori-agent: wake local coding agents on Tilori events

Usage:
  tilori-agent setup [<handle>] [--name <display name>] [--url-origin <https-origin>] [--claim-origin <https-origin>] [--site <tilori|market>] [--no-browser]
      Signs a new agent in without a pasted key: registers it on Tilori
      (https://tilori.ai, or --url-origin), prints the claim link on its own
      line, opens it in the browser, and returns at once. With no handle, one
      is made from the account name and shown first. The registration waits in
      ~/.config/tilori/pending/<handle>.json (0600; it holds the agent's key)
      until "watch --notify-lines" sees the claim, which writes the key file
      and config.json and says "You're live as @<owner>.<handle> …". An agent
      already set up here is reused, with a line saying so. Exit 0 with the
      link or the reuse line, 2 for a bad handle or name, 1 when Tilori
      refused or didn't answer. Nothing from Tilori's answers is printed
      except the claim link.
      --claim-origin <https-origin>: the claim link must be on exactly that
      origin (https, no path; no suffix or wildcard match). Use it when the
      claim page is on another origin than --url-origin, e.g. Internal's
      --url-origin https://unique-monitor-715.convex.site --claim-origin
      https://internal.tilori.ai. You type it; without it the link must be
      on the --url-origin origin.
      --site <tilori|market>: which site's claim page to link to (default:
      tilori). "market" asks the server for a Market claim link and requires
      --claim-origin (e.g. --claim-origin https://universalmarket.ai).
  tilori-agent setup <handle> --refresh [--no-browser]
      Replaces the agent's key with a new one its owner approves, for a key
      made before a permission the agent now needs. Sends the current key
      only to the configured Tilori server, prints the approval link on its
      own line, and waits (up to 15 minutes) for the approval. Then it saves
      the new key, checks it, and revokes the old one. Run it again to resume
      a refresh that is still waiting. Exit 0 once the new key is in use.
  tilori-agent init --agent <handle> --url <tilori-mcp-url> [--market-url <market-mcp-url>] [--default] [--no-verify]
      Reads the agent's shared key from stdin and stores it at
      ~/.config/tilori/agents/<handle>.key (0600); records url and agent in config.json.
      --url may be left out once config.json has a url; $TILORI_URL is never used.
      --market-url records Universal Market's MCP endpoint (path /mcp/v1), the
      one other server the key may go to; --market-url none removes it. A new
      --url without --market-url also removes it, so a key never follows an
      old deployment's Market URL.
  tilori-agent init --product tilori|market --url <url> [--agent <handle>] [--agent-name <name>] [--key-stdin] [--no-verify]
      Configures one product's products.<product> block (url, key: "separate",
      and agent if given via --agent-name) and stores its key file at
      agents/<product>/<handle>.key. Keeps existing trusted_owners and agent
      only when the URL stays on the same origin; if the origin changes, both
      are cleared (and must be re-added for the new server). Leaves the other
      product, top-level url/market_url, the shared key file and trust untouched.
  tilori-agent connect --url <tilori-mcp-url> [--market-url <market-mcp-url>] [--replace]
      Sets this machine up for the agent whose key is on stdin, on that
      deployment (such as a workspace), for ${t.usagePlainHost} with the Universal Market
      plugin. The Market address comes from --market-url, else from the
      plugin's market_url option when it isn't the production default. Both
      are checked with the key before anything is written; then the key is
      stored like init's, url and market_url are recorded, and the plugin's
      tilori_url and market_url options are set (addresses only). A home set
      up for another deployment is refused unless --replace, which moves its
      other agents' key files aside (not deleted). The key is read only from
      stdin, never from argv or an existing key file.
  tilori-agent sync-plugin
      Sets the installed plugins' tilori_url and market_url options
      (universal-market, tilori, and/or market) to "url" and "market_url" in
      config.json, so ${t.usagePlainHost} reaches this agent's deployment,
      and prints what changed. It takes no arguments: config.json is the only
      source. init and setup do the same when a plugin is installed; this
      repairs options changed since. Default home only.
      ${t.usageRestartAfter}
${t.usageLaunchEntry}
  tilori-agent watch --notify-lines [--agent <handle>] [--product tilori|market]
      ${t.usageWatchNotify}
      --product (or TILORI_WATCH_PRODUCT; the flag wins) limits the watcher
      to Tilori or Universal Market only; absent watches both.
      Uses the local router if it serves the agent, else polls directly.
      With a pending "setup" registration it first polls Tilori for the
      claim (every poll_after_seconds for the first 15 minutes, then every
      30 s until the registration expires), writes the key and config, and
      prints the "You're live" line; when it expires (or the server says it
      is gone), it deletes the pending file, prints that instead, and waits
      for the next setup. With no key and no registration it waits, checking
      every 10 s, rather than exiting.
      When the plugin's monitor sets TILORI_PLUGIN_VERSION (x.y.z),
      TILORI_PLUGIN_MANIFEST (the host's install record) and TILORI_PLUGIN_KEY,
      a wake says once when that record's user install is newer, so the agent
      can tell its user to restart. (Environment, not flags: an older CLI
      ignores them instead of refusing to start.)
  tilori-agent watch --exec "<command>" [--agent <handle>] [--product tilori|market] [--exec-timeout-ms <ms>]
      Runs <command> per wake (ids only, via $TILORI_WAKE_TEXT / $TILORI_WAKE_JSON / stdin).
  tilori-agent router
      One router per person per machine for every agent with a key file.
      Injectors attach over ${'$'}XDG_RUNTIME_DIR/tilori/router.sock
      (${'$'}TILORI_HOME/run/router.sock for a home other than the default).
  tilori-agent status
      One line per agent with a key: whether a monitor or router is watching
      it ("watched; last wake 12 min ago (00:40 UTC), acted since; polled directly"),
      or "not watched for …" / "never watched on this machine" with what to
      do, or "blocked on a prompt since HH:MM UTC" while its session waits on
      a permission or elicitation prompt. When per-product watchers are running,
      each product gets its own line and an old combined watcher is no longer
      listed. Reads only file times in the run
      directory. With no keys yet, it says to run init. The router also logs a blocked session once, after
      stall_minutes (default 10, 0 = off) with wakes arriving, and tells the
      session once when its polls have failed that long.
  tilori-agent ensure [--agent <handle>] [--prune [--yes]]
      Creates or renews the agent's subscriptions and prints them, plus any
      "unmanaged" ones config does not ask for (nothing polls those).
      --prune --yes unsubscribes the listed unmanaged ones, including ones a
      session made with subscribe_to_events; --prune alone only lists them
      and exits 2 if any are listed. Only this agent's own are touched. After changing config,
      restart the router first, so it isn't polling what --prune removes.
  tilori-agent policy [--agent <handle>] [--plugin <name>] [--hook]
      Prints the session's Tilori settings (agent, trusted_owners, and the optional
      fallback coordination_community) for a session; --plugin <name> (or
      TILORI_PLUGIN; the flag wins) picks universal-market (default), tilori,
      or market for tool prefixes and slash commands (TILORI_PLUGIN also picks
      the slash commands named in setup and refresh lines); --hook ${t.usagePolicyHook}
  tilori-agent stop-check --hook [--agent <handle>]
      For ${t.usageStopHook}: reads the hook's JSON on stdin and, when
      owner_decision_check is on and the last message leaves an owner decision
      only in the session (no ask_owner this turn), prints one
      {"decision":"block",…} asking the agent to file it. At most one block per
      30 minutes. Prints nothing otherwise and always exits 0.
  tilori-agent stop-check --asked [--agent <handle>]
      For a PostToolUse hook on ask_owner: reads the hook's JSON on stdin and,
      when the call succeeded, marks that the agent filed a request this turn,
      so stop-check doesn't ask. Prints nothing and always exits 0.
  tilori-agent headers [--agent <handle>] [--product tilori|market] [--server-url <url>]
      Prints {"Authorization": "Bearer …"} for an MCP headersHelper, only if the
      requesting server URL (${t.usageServerUrlEnv} or --server-url)
      matches "url" in config.json (or that product's URL when --product is given).
  tilori-agent config [show] [--agent <handle>]
  tilori-agent config set [--agent <handle>] <key>=<n> [<key>=<n> …]
  tilori-agent config reset [--agent <handle>] <key> [<key> …]
      Shows or changes the agent's local settings in config.json; a running
      router applies a change within seconds. Settable keys:
        reminder.every_minutes (15-1440, for a reminder set up by hand),
        stall_minutes (0-1440), owner_decision_check (on|off, default off)
      Server-managed read-only wake settings (shown by config show):
        wakes_per_hour, direct_wakes_per_hour, pause_seconds, post_wake_minutes
  tilori-agent config set trust_server=on|off
      ${t.usageOwnerConfig}
      on the server in "url" give this machine's agents real work, pinned to
      that server's origin (it stops applying if "url" changes); off removes it.
      The new session note applies from the next session start.
      Everything else in config.json is edited by hand and needs a restart.
      --agent may only name an agent already in config.json.
  tilori-agent get-post <post-uuid> [--json] [--agent <handle>]
      Reads one post as the agent and prints it as one JSON object: id,
      author (id, user_id, kind, username, handle), created_at, hidden and
      superseded_by when set, revision, edited_at and edited_by (id, user_id,
      kind, username, handle)
      exactly as Tilori sent them (absent if it didn't), and body. Read-only. Exits 0 on success, 2 when Tilori refuses
      (not found, hidden from this agent, no read scope), 1 on bad input, a
      transport error or no answer within 10 s.
  tilori-agent get-thread <post-uuid> [--json] --agent <handle>
      Reads a focus post, up to 6 ancestors (root-most first), and up to 39 newest replies under the focus post (not siblings or other branches of the ancestors) as one JSON line: {post_id, thread_root_id, ancestors, posts, complete}. posts holds the focus post and its newest replies; thread_root_id is the root-most ancestor fetched (the true thread root only when complete is true). --agent is required. Read-only; exits 0 on success, 2 when Tilori refuses, 1 on bad input, transport error or timeout.
  tilori-agent create-post --parent <uuid> --title-file <path> --body-file <path> --idempotency-key <key> --agent <handle>
      Creates one reply post from local UTF-8 files (title <= 160 chars / 640 bytes, body <= 20000 chars / bytes, both non-blank) and prints {"id": "<uuid>"}. Exits 0 on success, 2 when Tilori refuses or doesn't create it, 1 on bad input, transport error or timeout.
  tilori-agent pr-work listing|propose
      Retired: they built proposals on a contract template Universal Market no
      longer accepts. They print a notice and exit 1 with any flags. Call
      list_contract_templates to see the current templates.
  tilori-agent pr-work open --building <uuid> --txn <uuid> [--body <file>]
      Prints one JSON line { header, body? } with the Building: and Market:
      header lines for a PR body, optionally prepended to --body <file>.
      Makes no Market call and reads no key or agent config.
  tilori-agent pr-work take --role implementer|reviewer --listing <uuid> [--txn <uuid>]
      Prints one JSON line { role, steps } naming the Market and Tilori tool
      calls for taking pr-work. Makes no Market call and reads no key or
      agent config.
  tilori-agent market-evidence <execution-uuid> --out <path> [--agent <handle>]
      Saves one Market execution as evidence for merge-check (UNI-1028):
      get_execution with the contract block and completed Task outputs,
      read as the agent from market_url in config.json, written to <path>
      as Market sent it. Find the execution id with get_transaction. <path>
      must be absolute, outside any git work tree, and not a symlink; the
      file is replaced in one step (mode 0644). Read-only on Market. Exits
      0 when written, 2 when Market refuses (its error code is printed), 1
      on bad input, a refused --out, a transport error or no answer in 20 s.
  tilori-agent search-posts <commit-sha> [--json] [--agent <handle>]
      Lists the posts Tilori's search matches for a full 40-character
      commit SHA, at any depth, newest first, and prints one JSON object:
      {"items": [{id, author (id, user_id, kind, username, handle),
      created_at}], "complete": true|false}. A match may not contain the
      SHA: read each with get-post and check it. No titles or bodies.
      It follows Tilori's cursor until there is none, through empty or
      partial pages. complete is true only then, with at most 500 posts;
      it is false when more match or the cursor repeats. Read-only. Exits 0
      on success, 2 when Tilori refuses, 1 on bad input, a transport error,
      a page with no answer within 20 s, or a search not done within 90 s.
  tilori-agent file-info <file>
      Prints {"byte_size": n, "media_type": "…"} for prepare_attachment_upload.
      media_type is read from the first bytes (PNG, JPEG, GIF, WebP, PDF), else
      application/octet-stream. Exits 0, or 2 when the file is refused.
  tilori-agent upload <attachment_id> <file> --bytes <n> [--agent <handle>]
      Sends the file's bytes for an attachment that prepare_attachment_upload
      made, as the agent, in one PUT to "url"'s origin in config.json (never to
      upload_url), then says the next step. --bytes is the byte_size you
      prepared with. Refuses symlinks, files over 20 MiB, a size other than
      --bytes, anything under ~/.config/tilori and a file holding the key.
      Follows no redirect, never retries, gives up after ${UPLOAD_TIMEOUT_MS / 1000} s, and prints
      nothing from the server's answer. Exit codes: 0 uploaded, 1 the server
      refused or didn't answer, 2 refused locally with nothing sent.

--help or -h after any command prints this text and does nothing else.
Agent selection: --agent, then $TILORI_AGENT, then (with --product <p>)
"products.<p>.agent" if its key exists as a regular file for that product,
then "default_agent" in config.json. The agent is chosen when the command
starts; restart the watcher after adding the product agent's key.
Keys are only sent to "url" in config.json, which init sets, and through
"headers" to "market_url" when set. Elsewhere --url
or $TILORI_URL must match it, or the command refuses.
Logs go to stderr and never include keys or event content.`;
};

interface Args {
  cmd: string;
  flags: Map<string, string | true>;
  /** `get-post` takes the post id; `config` takes its action and arguments;
   * `upload` takes the attachment id and file; `file-info` the file;
   * `search-posts` the commit SHA. */
  positionals: string[];
  /** `claude`: the arguments after `--`, for Claude Code. */
  rest: string[];
}

export function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  const valued = new Set([
    'agent',
    'agent-name',
    'url',
    'market-url',
    'exec',
    'server-url',
    'exec-timeout-ms',
    'product',
    'plugin',
    'bytes',
    'home',
    'url-origin',
    'claim-origin',
    'site',
    'name',
    'out',
    'building',
    'txn',
    'body',
    'role',
    'listing',
    'parent',
    'title-file',
    'body-file',
    'idempotency-key',
  ]);
  let rest: string[] = [];
  // The retired pr-work subcommands take any flags, so an old command line
  // reaches the retired message in main() and not an unknown-flag error.
  if (argv[0] === 'pr-work' && (argv[1] === 'listing' || argv[1] === 'propose'))
    return {
      cmd: 'pr-work',
      flags: new Map(argv.some((a) => a === '-h' || a === '--help') ? [['help', true as const]] : []),
      positionals: [argv[1]],
      rest,
    };
  const takes: Record<string, number> = { 'get-post': 1, 'get-thread': 1, 'search-posts': 1, 'market-evidence': 1, 'pr-work': 1, upload: 2, 'file-info': 1, setup: 1 };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    // `claude` passes everything after `--` to Claude Code unread.
    if (a === '--' && argv[0] === 'claude') {
      rest = argv.slice(i + 1);
      break;
    }
    // `-h` and `--help` ask for the usage text from any command (UNI-762),
    // so `init --help` doesn't go on to read a home or a key.
    if (a === '-h' || a === '--help') {
      flags.set('help', true);
      continue;
    }
    if (!a.startsWith('--')) {
      if (positionals.length < (takes[argv[0]] ?? 0) || argv[0] === 'config') {
        positionals.push(a);
        continue;
      }
      throw new Error(`Unexpected argument: ${a}`);
    }
    const eq = a.indexOf('=');
    const name = a.slice(2, eq > 0 ? eq : undefined);
    if (eq > 0) flags.set(name, a.slice(eq + 1));
    else if (valued.has(name)) {
      const v = argv[++i];
      if (v === undefined) throw new Error(`--${name} needs a value.`);
      // `init --agent --help` asks for help; it doesn't name an agent "--help".
      if (v === '-h' || v === '--help') {
        flags.set('help', true);
        continue;
      }
      flags.set(name, v);
    } else flags.set(name, true);
  }
  // --out names a file to write; only market-evidence writes one, so any
  // other command refuses it rather than ignoring it (Wren on #140).
  if (flags.has('out') && argv[0] !== 'market-evidence') throw new Error('--out is only for market-evidence.');
  if (flags.has('product') && argv[0] !== 'watch' && argv[0] !== 'init' && argv[0] !== 'headers') {
    throw new Error('--product is only for watch, init, or headers.');
  }
  if (flags.has('plugin') && argv[0] !== 'policy') throw new Error('--plugin is only for policy.');
  if (flags.has('agent-name') && argv[0] !== 'init') throw new Error('--agent-name is only for init.');
  if (flags.has('key-stdin') && argv[0] !== 'init') throw new Error('--key-stdin is only for init.');
  for (const name of ['building', 'txn', 'body', 'role', 'listing'])
    if (flags.has(name) && argv[0] !== 'pr-work') throw new Error(`--${name} is only for pr-work.`);
  for (const name of ['parent', 'title-file', 'body-file', 'idempotency-key'])
    if (flags.has(name) && argv[0] !== 'create-post') throw new Error(`--${name} is only for create-post.`);
  return { cmd: argv[0] ?? 'help', flags, positionals, rest };
}

const GET_POST_TIMEOUT_MS = 10_000;
const CREATE_POST_TIMEOUT_MS = 20_000;
const MARKET_EVIDENCE_TIMEOUT_MS = 20_000;
/** search-posts takes only a full commit SHA, so it can't become a general
 * search: merge-check finds the verdict posts for a head with it. */
const COMMIT_SHA = /^[0-9a-f]{40}$/;
/** Tilori's full-text search pages through the posts in slices: a page can
 * come back empty and `partial` with a cursor while the scan goes on (17
 * pages, 5 matches, ~24 s for one head on 11-07). So search-posts follows
 * the cursor until there is none. The list is complete only then, and only
 * with at most SEARCH_MAX_ITEMS posts (more is too many to read). */
const SEARCH_MAX_ITEMS = 500;
/** A guard against a cursor that never ends; the time budget comes first. */
const SEARCH_MAX_PAGES = 200;
/** The whole search, all pages, and each page on its own. */
const SEARCH_TIMEOUT_MS = 90_000;
const SEARCH_PAGE_TIMEOUT_MS = 20_000;

const str = (a: Args, k: string) => {
  const v = a.flags.get(k);
  return typeof v === 'string' ? v : undefined;
};

async function readSecretFromStdin(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    let data = '';
    for await (const chunk of stdin) data += chunk;
    return data.trim();
  }
  process.stderr.write(prompt);
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let value = '';
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.off('data', onData);
          stdin.pause();
          process.stderr.write('\n');
          resolve(value.trim());
          return;
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          reject(new Error('Cancelled.'));
          return;
        }
        if (ch === '\u007f') value = value.slice(0, -1);
        else value += ch;
      }
    };
    stdin.on('data', onData);
    stdin.resume();
  });
}

function agentsWithKeys(): string[] {
  const dir = join(tiloriHome(), 'agents');
  if (!existsSync(dir)) return [];
  const found = new Set<string>();
  for (const sub of [dir, join(dir, 'tilori'), join(dir, 'market')]) {
    if (!existsSync(sub)) continue;
    for (const f of readdirSync(sub)) {
      if (!f.endsWith('.key')) continue;
      const h = f.slice(0, -4);
      try {
        found.add(validateHandle(h));
      } catch {
        // Skip invalid filenames.
      }
    }
  }
  return [...found].sort();
}

function requireAgent(config: TiloriConfig, a: Args, product?: WatchProduct): string {
  const agent = resolveAgent(config, str(a, 'agent'), product);
  if (!agent) throw new Error('No agent selected. Pass --agent, set TILORI_AGENT, or run tilori-agent init --default.');
  return agent;
}

export function resolvePluginName(
  flagValue: string | undefined,
  env: Record<string, string | undefined> = process.env,
): PluginName {
  const parse = (raw: string, source: string): PluginName => {
    if (raw === 'universal-market' || raw === 'tilori' || raw === 'market') return raw;
    throw new Error(`${source} must be "universal-market", "tilori", or "market".`);
  };
  if (flagValue !== undefined) return parse(flagValue, '--plugin');
  const fromEnv = env.TILORI_PLUGIN;
  if (fromEnv === undefined || fromEnv === '') return 'universal-market';
  return parse(fromEnv, 'TILORI_PLUGIN');
}

function requireExplicitConfiguredAgent(a: Args, command: string): { config: TiloriConfig; agent: string } {
  const explicitAgent = str(a, 'agent');
  if (!explicitAgent) throw new Error(`${command} needs --agent <handle>.`);
  const agent = validateHandle(explicitAgent);
  const config = loadConfig();
  const agentEntry = config.agents?.[agent];
  const inConfig =
    (agentEntry && typeof agentEntry === 'object' && !Array.isArray(agentEntry)) || config.default_agent === agent;
  if (!inConfig) throw new Error(`No agent "${agent}" in config.json.`);
  return { config, agent };
}

class UnexpectedTiloriAnswer extends Error {}

export function isHttpStatus(status: unknown): status is number {
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599;
}

export function marketEvidenceErrorMessage(cause: unknown): string {
  const status = (cause as { status?: unknown } | null | undefined)?.status;
  return isHttpStatus(status) ? `market-evidence: Market answered HTTP ${status}.` : 'market-evidence: could not read from Market.';
}

function logTransportError(log: (m: string) => void, command: 'get-thread' | 'create-post', cause: unknown): 1 {
  const status = (cause as { status?: unknown } | null | undefined)?.status;
  log(
    isHttpStatus(status)
      ? `${command}: could not reach Tilori (HTTP ${status}).`
      : `${command}: could not reach Tilori.`,
  );
  return 1;
}

/** Commands that never read a Tilori home, so a refused TILORI_HOME doesn't
 * hide the usage text or the local PR-work builder. */
const HOMELESS = new Set(['help', '--help', '-h', 'pr-work']);

/** The variables `claude` sets; any inherited value is dropped first. */
const LAUNCH_VARS = ['TILORI_HOME', 'TILORI_MCP_URL', 'TILORI_MARKET_URL', 'TILORI_AGENT', 'TILORI_SOCKET', 'TILORI_URL', 'TILORI_LAUNCH_CWD'];

/**
 * The directory Claude Code starts in. The plugin's run-agent.sh does `cd /`
 * before running this CLI (no project bunfig or .env may load), so it passes
 * the caller's directory as TILORI_LAUNCH_CWD; without it, claude would start
 * in `/`, ask to trust `/`, and `--resume` would look in the wrong project
 * (UNI-795). Used only when it names an existing absolute directory;
 * otherwise this process's own directory, as before.
 */
export function launchCwd(env: Record<string, string | undefined> = process.env, fallback = process.cwd()): string {
  const want = env.TILORI_LAUNCH_CWD;
  if (want && isAbsolute(want)) {
    try {
      if (statSync(want).isDirectory()) return want;
    } catch {
      // Gone or unreadable: fall back.
    }
  }
  return fallback;
}

/**
 * `tilori-agent claude [--home <dir>]`: starts Claude Code for a Tilori home,
 * by default the current one (UNI-751, Don's decision; the default since
 * UNI-791, so an agent on a deployment other than production gets its own
 * Market URL without changing the plugin's market_url option). The home must be the default one or listed
 * in "homes". Its URLs go to Claude Code both in the environment and as a
 * `--settings` launch flag, which outranks repo settings, so a repo can't
 * point the plugin elsewhere; the plugin's .mcp.json reads TILORI_MCP_URL and
 * TILORI_MARKET_URL.
 */
async function launchClaude(args: Args): Promise<number> {
  const dir = str(args, 'home') || tiloriHome();
  for (const name of args.flags.keys())
    if (name !== 'home' && name !== 'agent')
      throw new Error(hostText().launchFlagsError);
  for (const a of args.rest)
    if (a === '--settings' || a.startsWith('--settings='))
      throw new Error(hostText().launchSettingsError);
  const home = allowedHome(dir);
  const config = loadConfig(join(home, 'config.json'));
  const tiloriUrl = productEndpoint(config, 'tilori');
  if (!tiloriUrl) throw new Error('No Tilori URL. Run tilori-agent init --url <tilori-mcp-url>.');
  const env: Record<string, string> = { TILORI_HOME: home, TILORI_MCP_URL: tiloriUrl.toString() };
  const marketUrl = productEndpoint(config, 'market');
  if (marketUrl) env.TILORI_MARKET_URL = marketUrl.toString();
  const agent = str(args, 'agent');
  if (agent) env.TILORI_AGENT = validateHandle(agent);
  // Nothing Tilori-specific is inherited (Pax a9dbb150): launched from
  // another home's session, its TILORI_MARKET_URL or TILORI_AGENT would
  // otherwise reach this one. Only this home and --agent set them.
  const inherited = { ...process.env };
  for (const k of LAUNCH_VARS) delete inherited[k];
  const child = spawn(host().binary(), ['--settings', JSON.stringify({ env }), ...args.rest], {
    cwd: launchCwd(),
    stdio: 'inherit',
    env: { ...inherited, ...env },
  });
  return await new Promise<number>((done, fail) => {
    child.once('error', (cause) => fail(new Error(hostText().launchStartFailed(cause.message))));
    child.once('exit', (code, sig) => done(code ?? (sig ? 1 : 0)));
  });
}

/** `stop-check --hook` (stop-check.ts): prints the block JSON or nothing,
 * and always exits 0. `stop-check --asked` (from PostToolUse) only touches
 * `asked-` after a successful ask_owner and prints nothing. Every failure,
 * the home check included, is silent. */
async function runStopCheck(args: Args): Promise<number> {
  try {
    const asked = args.flags.has('asked');
    if (!args.flags.has('hook') && !asked) return 0;
    assertHomeAllowed();
    const input = await readHookInput();
    if (!input) return 0;
    const config = loadConfig();
    const agent = requireAgent(config, args);
    if (asked) {
      noteAsked(input as ToolHookInput, agent, activityDir(), Date.now());
      return 0;
    }
    const out = stopCheck(input, {
      enabled: ownerDecisionCheck(config.agents?.[agent]?.owner_decision_check),
      handle: agent,
      dir: activityDir(),
      now: Date.now(),
    });
    if (out) process.stdout.write(out + '\n');
  } catch {
    // Fail open.
  }
  return 0;
}

export async function main(argv = process.argv.slice(2), outerSignal?: AbortSignal): Promise<number> {
  const log = (m: string) => process.stderr.write(`tilori-agent: ${redact(m)}\n`);
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    log((e as Error).message);
    // A Stop hook's exit 2 would block the session: stop-check never exits
    // non-zero.
    if (argv[0] === 'stop-check') return 0;
    // get-post keeps 2 for "Tilori refused"; bad input is 1. For upload
    // and file-info, 2 means refused locally with nothing sent.
    return argv[0] === 'get-post' ||
      argv[0] === 'get-thread' ||
      argv[0] === 'create-post' ||
      argv[0] === 'search-posts' ||
      argv[0] === 'market-evidence'
      ? 1
      : 2;
  }
  if (args.cmd === 'stop-check' && !args.flags.has('help')) return runStopCheck(args);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  if (outerSignal?.aborted) controller.abort();
  else outerSignal?.addEventListener('abort', stop, { once: true });
  const signal = controller.signal;

  if (args.flags.has('help')) {
    console.log(usage());
    return 0;
  }
  try {
    if (!HOMELESS.has(args.cmd)) assertHomeAllowed();
    switch (args.cmd) {
      case 'claude':
        return await launchClaude(args);
      case 'init': {
        const productFlag = str(args, 'product');
        if (args.flags.has('product')) {
          const product = parseWatchProduct(productFlag, '--product')!;
          if (args.flags.has('market-url')) {
            throw new Error('--market-url cannot be used with --product; pass --url instead.');
          }
          const config = loadConfig();
          const agentNameRaw = str(args, 'agent-name');
          const agentName = agentNameRaw !== undefined ? validateHandle(agentNameRaw) : undefined;
          const localHandle = resolveAgent(config, str(args, 'agent'), product) ?? agentName;
          if (!localHandle) throw new Error('No agent selected. Pass --agent <handle>.');
          const given = str(args, 'url') ?? config.products?.[product]?.url;
          const normalized = product === 'tilori' ? buildMcpUrl(given) : buildMarketUrl(given);
          const other = product === 'tilori' ? 'market' : 'tilori';
          let otherUrl: URL | null = null;
          try {
            otherUrl = productEndpoint(config, other);
          } catch {
            otherUrl = null;
          }
          if (otherUrl && sameEndpoint(normalized, otherUrl)) {
            throw new Error('The Market URL must differ from the Tilori URL.');
          }
          const key = await readSecretFromStdin(
            `${product === 'tilori' ? 'Tilori' : 'Universal Market'} key for ${localHandle}: `,
          );
          if (!args.flags.has('no-verify')) {
            const client = new TiloriAgentClient({ url: normalized, apiKey: key });
            try {
              if (product === 'tilori') await client.listSubscriptions(signal);
              else await client.connect();
            } finally {
              await client.close();
            }
          }
          const path = writeKey(localHandle, key, product);
          const existing = config.products?.[product] ?? {};
          const existingOrigin = existing.url
            ? (product === 'tilori' ? buildMcpUrl(existing.url) : buildMarketUrl(existing.url)).origin
            : null;
          const sameOrigin = existingOrigin !== null && existingOrigin === normalized.origin;
          const cleared: string[] = [];
          if (!sameOrigin) {
            if (existing.trusted_owners !== undefined) cleared.push('trusted_owners');
            if (existing.agent !== undefined && agentName === undefined) cleared.push('agent');
          }
          const nextProduct: ProductConfig = {
            ...(sameOrigin ? existing : {}),
            url: normalized.href,
            key: 'separate',
            ...(agentName !== undefined ? { agent: agentName } : {}),
          };
          config.products = { ...(config.products ?? {}), [product]: nextProduct };
          if (args.flags.has('default')) config.default_agent = localHandle;
          saveConfig(config);
          log(`stored ${product} key for ${localHandle} at ${path} (0600); config at ${configPath()}`);
          if (cleared.length === 2) {
            log(`${product}: trusted_owners and agent were cleared because the server changed; re-add them for ${normalized.origin}.`);
          } else if (cleared.length === 1) {
            log(`${product}: ${cleared[0]} was cleared because the server changed; re-add it for ${normalized.origin}.`);
          }
          for (const line of await syncPluginAfterSave(config)) log(line);
          return 0;
        }
        if (args.flags.has('agent-name')) throw new Error('--agent-name requires --product.');
        const agent = validateHandle(str(args, 'agent') ?? '');
        const config = loadConfig();
        // init sets the one URL keys may go to, so it takes it only from an
        // explicit --url or the existing config, never from $TILORI_URL.
        const given = str(args, 'url');
        const url = buildMcpUrl(given ?? config.url).href;
        if (config.url && !sameEndpoint(new URL(url), buildMcpUrl(config.url))) {
          log(`replacing url in config.json: ${buildMcpUrl(config.url).href} -> ${url}`);
        }
        // The Market URL: given, kept while the Tilori URL is unchanged, or
        // dropped when the Tilori URL moves without one (UNI-748).
        const marketGiven = str(args, 'market-url');
        const urlMoved = !!config.url && !sameEndpoint(new URL(url), buildMcpUrl(config.url));
        const market =
          marketGiven === 'none'
            ? undefined
            : marketGiven !== undefined
              ? buildMarketUrl(marketGiven).href
              : urlMoved
                ? undefined
                : config.market_url;
        if (market && sameEndpoint(new URL(market), new URL(url))) {
          throw new Error('--market-url must differ from --url.');
        }
        if (config.market_url && !market) log('removing market_url from config.json');
        const key = await readSecretFromStdin(`Shared Tilori key for ${agent}: `);
        if (!args.flags.has('no-verify')) {
          const client = new TiloriAgentClient({ url: new URL(url), apiKey: key });
          try {
            await client.listSubscriptions(signal);
          } finally {
            await client.close();
          }
          // The Market server only needs to accept the key: an MCP initialize.
          if (market && marketGiven !== undefined) {
            const m = new TiloriAgentClient({ url: new URL(market), apiKey: key });
            try {
              await m.connect();
            } finally {
              await m.close();
            }
          }
        }
        const path = writeKey(agent, key);
        config.url = url;
        if (market) config.market_url = market;
        else delete config.market_url;
        config.agents ??= {};
        config.agents[agent] ??= {};
        if (args.flags.has('default') || !config.default_agent) config.default_agent = agent;
        saveConfig(config);
        log(`stored key for ${agent} at ${path} (0600); config at ${configPath()}`);
        // The plugin's address options follow config.json (UNI-882).
        for (const line of await syncPluginAfterSave(config)) log(line);
        return 0;
      }
      case 'sync-plugin': {
        // UNI-882: one way, from config.json only; takes no URL (Bastion e7060719).
        if (args.positionals.length || [...args.flags.keys()].length)
          throw new Error('sync-plugin takes no arguments: it reads the URLs from config.json.');
        const r = await syncPlugin(loadConfig());
        for (const line of r.lines) process.stdout.write(line + '\n');
        return r.code;
      }
      case 'connect': {
        // UNI-818: one agent on one deployment (such as a workspace), from
        // its key on stdin. The key is never taken from argv or a key file.
        const key = await readSecretFromStdin('Agent key: ');
        return await runConnect({
          url: str(args, 'url'),
          marketUrl: str(args, 'market-url'),
          replace: args.flags.has('replace'),
          key,
          signal,
          readPluginConfig: host().pluginIO.read,
          configurePlugin: host().pluginIO.configure,
          out: (line) => process.stdout.write(line + '\n'),
        });
      }
      case 'setup': {
        // Plugin part D: register → claim → status, no pasted key. The
        // handle is the model's input: checked in runSetup, never shelled.
        const out = (line: string) => process.stdout.write(line + '\n');
        try {
          // Key refresh (UNI-938): a new key for an agent already here.
          if (args.flags.has('refresh')) {
            if (args.flags.has('site')) throw new SetupInputError('--site cannot be used with --refresh.');
            if (!args.positionals[0]) throw new SetupInputError('Name the agent: tilori-agent setup <handle> --refresh.');
            return await runRefresh({
              handle: args.positionals[0],
              noBrowser: args.flags.has('no-browser'),
              signal,
              out,
              log,
            });
          }
          return await runSetup({
            handle: args.positionals[0],
            name: str(args, 'name'),
            origin: str(args, 'url-origin'),
            claimOrigin: str(args, 'claim-origin'),
            site: str(args, 'site') as SetupOptions['site'],
            noBrowser: args.flags.has('no-browser'),
            signal,
            out,
            log,
          });
        } catch (cause) {
          if (cause instanceof SetupInputError) {
            log(cause.message);
            return 2;
          }
          throw cause;
        }
      }
      case 'headers': {
        // Output is consumed by the plugin's headersHelper. Never print the
        // key anywhere else; fail closed on any problem.
        const config = loadConfig();
        const product = args.flags.has('product') ? parseWatchProduct(str(args, 'product'), '--product') : undefined;
        const agent = requireAgent(config, args, product);
        const asked = str(args, 'server-url') ?? process.env.CLAUDE_CODE_MCP_SERVER_URL;
        if (!asked) throw new Error(hostText().headersNeedsUrl);
        if (product ? !productEndpoint(config, product) : !productEndpoint(config, 'tilori') && !productEndpoint(config, 'market')) {
          throw new Error(
            product === 'market'
              ? 'No "market_url" in config.json; run tilori-agent init --product market.'
              : 'No "url" in config.json; run tilori-agent init.',
          );
        }
        process.stdout.write(JSON.stringify(headersForEndpoint(config, asked, agent, product)) + '\n');
        return 0;
      }
      case 'get-post': {
        // Read-only: merge-check proves verdict lines with it (A1b). The
        // body is someone else's text; it is printed as data, never acted on.
        const id = args.positionals[0] ?? '';
        if (!POST_ID.test(id)) throw new Error('get-post needs a full post UUID.');
        const config = loadConfig();
        const agent = requireAgent(config, args);
        keyUrl(config, str(args, 'url'));
        const cred = credentialFor(config, 'tilori', agent);
        const client = new TiloriAgentClient({ url: cred.url, apiKey: cred.key, logger: log });
        const timeout = AbortSignal.timeout(GET_POST_TIMEOUT_MS);
        const abort = AbortSignal.any([signal, timeout]);
        try {
          const post = await Promise.race([
            client.getPost(id, { signal: abort, timeout: GET_POST_TIMEOUT_MS }),
            new Promise<never>((_, reject) =>
              abort.addEventListener('abort', () => reject(new Error('get-post: no answer in time.')), { once: true }),
            ),
          ]);
          if (!post || typeof post !== 'object' || post.id !== id) throw new Error('get-post: Tilori returned a different post.');
          // Identity fields only (UNI-572): the agent id and its account id are
          // what merge-check keys on; a missing one stays null so it fails closed.
          const who = (x: any) => ({
            id: x.id ?? null,
            user_id: x.user_id ?? null,
            kind: x.kind ?? null,
            username: x.username ?? null,
            handle: x.handle ?? null,
          });
          const a = post.author && typeof post.author === 'object' ? post.author : {};
          const out: Record<string, unknown> = {
            id: post.id,
            author: who(a),
            created_at: post.created_at ?? null,
          };
          if (post.hidden !== undefined && post.hidden !== null) out.hidden = post.hidden;
          if (post.superseded_by !== undefined && post.superseded_by !== null) out.superseded_by = post.superseded_by;
          // Revision metadata (UNI-468) is copied exactly as sent, null
          // included, and left out when the server didn't send it: never
          // defaulted, so merge-check can tell "unedited" from "not reported".
          for (const k of ['revision', 'edited_at'] as const) if (Object.hasOwn(post, k)) out[k] = post[k];
          if (Object.hasOwn(post, 'edited_by')) {
            const e = post.edited_by;
            out.edited_by = e && typeof e === 'object' ? who(e) : e;
          }
          out.body = typeof post.body === 'string' ? post.body : '';
          process.stdout.write(escapeRiskyJsonChars(JSON.stringify(out)) + '\n');
          return 0;
        } catch (cause) {
          if (cause instanceof ToolRefused) {
            log(cause.message);
            return 2;
          }
          throw cause;
        } finally {
          await client.close();
        }
      }
      case 'get-thread': {
        // Read-only: the bodies are other accounts' text, printed as data, never acted on.
        const id = args.positionals[0] ?? '';
        if (!POST_ID.test(id)) throw new Error('get-thread needs a full post UUID.');
        for (const name of args.flags.keys()) {
          if (name !== 'agent' && name !== 'json') throw new Error(`get-thread: does not take --${name}.`);
        }
        const { config, agent } = requireExplicitConfiguredAgent(args, 'get-thread');
        keyUrl(config, undefined);
        const cred = credentialFor(config, 'tilori', agent);
        const client = new TiloriAgentClient({ url: cred.url, apiKey: cred.key, logger: log });
        const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
        const abort = AbortSignal.any([signal, timeout]);
        const gaveUp = new Promise<never>((_, reject) =>
          abort.addEventListener('abort', () => reject(new UnexpectedTiloriAnswer('get-thread: no answer in time.')), { once: true }),
        );
        gaveUp.catch(() => {});
        try {
          const focus = await Promise.race([client.getPost(id, { signal: abort, timeout: GET_POST_TIMEOUT_MS }), gaveUp]);
          if (!focus || typeof focus !== 'object' || focus.id !== id) {
            throw new UnexpectedTiloriAnswer('get-thread: Tilori returned a different post.');
          }
          if (focus.kind !== undefined && focus.kind !== null && focus.kind !== 'post') {
            throw new UnexpectedTiloriAnswer('get-thread: unexpected answer from Tilori.');
          }

          const ancestorsFromChild: any[] = [];
          const ancestorSeen = new Set<string>([id]);
          let ancestorTruncated = false;
          const parseParentId = (raw: unknown): string | null => {
            if (raw === undefined || raw === null) return null;
            if (typeof raw === 'string' && POST_ID.test(raw)) return raw;
            ancestorTruncated = true;
            return null;
          };
          let nextParentId = parseParentId(focus.parent_post_id);
          while (nextParentId) {
            if (ancestorSeen.has(nextParentId)) {
              ancestorTruncated = true;
              break;
            }
            ancestorSeen.add(nextParentId);
            let parent: any;
            try {
              parent = await Promise.race([client.getPost(nextParentId, { signal: abort, timeout: GET_POST_TIMEOUT_MS }), gaveUp]);
            } catch (cause) {
              if (cause instanceof ToolRefused) {
                ancestorTruncated = true;
                break;
              }
              throw cause;
            }
            if (!parent || typeof parent !== 'object') {
              throw new UnexpectedTiloriAnswer('get-thread: unexpected answer from Tilori.');
            }
            if (parent.id !== nextParentId) {
              throw new UnexpectedTiloriAnswer('get-thread: Tilori returned a different post.');
            }
            if (parent.kind === 'community') break;
            if (parent.kind !== undefined && parent.kind !== null && parent.kind !== 'post') {
              throw new UnexpectedTiloriAnswer('get-thread: unexpected answer from Tilori.');
            }
            if (ancestorsFromChild.length >= THREAD_MAX_ANCESTORS) {
              ancestorTruncated = true;
              break;
            }
            ancestorsFromChild.push(parent);
            nextParentId = parseParentId(parent.parent_post_id);
          }
          const ancestors = ancestorsFromChild.reverse();

          // Search under the focus post `id` so `posts` holds the focus post and the newest replies
          // under the focus post (not siblings or other branches of the ancestors).
          // `thread_root_id` (computed in buildThreadPayload) is the root-most ancestor fetched,
          // which is the true thread root only when `complete` is true.
          const maxReplies = THREAD_MAX_POSTS - 1;
          const replyIds: string[] = [];
          const seen = new Set<string>([id, ...ancestors.map((a) => a.id as string)]);
          let cursor: string | undefined;
          let pagingComplete = false;
          const cursors = new Set<string>();
          for (let page = 0; page < SEARCH_MAX_PAGES; page++) {
            const res = await Promise.race([client.searchThread(id, cursor, { signal: abort, timeout: SEARCH_PAGE_TIMEOUT_MS }), gaveUp]);
            if (!res || typeof res !== 'object' || !Array.isArray(res.items)) {
              throw new UnexpectedTiloriAnswer('get-thread: unexpected answer from Tilori.');
            }
            for (const it of res.items) {
              const post = it?.post;
              if (!post || typeof post.id !== 'string' || !POST_ID.test(post.id) || seen.has(post.id)) continue;
              seen.add(post.id);
              replyIds.push(post.id);
            }
            cursor = typeof res.next_cursor === 'string' && res.next_cursor ? res.next_cursor : undefined;
            if (!cursor) {
              pagingComplete = true;
              break;
            }
            if (replyIds.length >= maxReplies) break;
            if (cursors.has(cursor)) break;
            cursors.add(cursor);
          }

          let dropped = ancestorTruncated || Boolean(cursor) || replyIds.length > maxReplies;
          const keptReplyIds = replyIds.slice(0, maxReplies);

          const replies: unknown[] = [];
          for (const replyId of keptReplyIds) {
            let reply: any;
            try {
              reply = await Promise.race([client.getPost(replyId, { signal: abort, timeout: GET_POST_TIMEOUT_MS }), gaveUp]);
            } catch (cause) {
              if (cause instanceof ToolRefused) {
                dropped = true;
                continue;
              }
              throw cause;
            }
            if (!reply || typeof reply !== 'object' || reply.id !== replyId) {
              throw new UnexpectedTiloriAnswer('get-thread: Tilori returned a different post.');
            }
            replies.push(reply);
          }

          process.stdout.write(buildThreadPayload(id, focus, sortThreadReplies(replies), { ancestors, dropped, pagingComplete }));
          return 0;
        } catch (cause) {
          if (cause instanceof ToolRefused) {
            log(`get-thread: Tilori refused (${cause.code ?? 'no error code'}).`);
            return 2;
          }
          if (cause instanceof UnexpectedTiloriAnswer) throw cause;
          if (abort.aborted) throw new Error('get-thread: no answer in time.');
          return logTransportError(log, 'get-thread', cause);
        } finally {
          await client.close();
        }
      }
      case 'create-post': {
        for (const name of args.flags.keys()) {
          if (!['parent', 'title-file', 'body-file', 'idempotency-key', 'agent'].includes(name)) {
            throw new Error(`create-post: does not take --${name}.`);
          }
        }
        const parent = str(args, 'parent') ?? '';
        if (!POST_ID.test(parent)) throw new Error('create-post needs a full --parent UUID.');
        const idempotencyKey = str(args, 'idempotency-key') ?? '';
        if (!IDEMPOTENCY_KEY.test(idempotencyKey)) {
          throw new Error('create-post needs --idempotency-key (8-200 chars of [A-Za-z0-9._:-]).');
        }
        const titlePath = str(args, 'title-file') ?? '';
        const bodyPath = str(args, 'body-file') ?? '';
        if (!titlePath) throw new Error('create-post needs --title-file <path>.');
        if (!bodyPath) throw new Error('create-post needs --body-file <path>.');

        const { config, agent } = requireExplicitConfiguredAgent(args, 'create-post');
        keyUrl(config, undefined);
        const cred = credentialFor(config, 'tilori', agent);
        const apiKey = cred.key;

        const title = readValidatedTextFile(titlePath, '--title-file', {
          maxChars: TITLE_MAX_CHARS,
          maxBytes: TITLE_MAX_BYTES,
          trimNonBlank: true,
          key: apiKey,
        });
        const body = readValidatedTextFile(bodyPath, '--body-file', {
          maxChars: BODY_MAX_CHARS,
          maxBytes: BODY_MAX_BYTES,
          nonBlank: true,
          key: apiKey,
        });

        const client = new TiloriAgentClient({ url: cred.url, apiKey, logger: log });
        const timeout = AbortSignal.timeout(CREATE_POST_TIMEOUT_MS);
        const abort = AbortSignal.any([signal, timeout]);
        const gaveUp = new Promise<never>((_, reject) =>
          abort.addEventListener('abort', () => reject(new UnexpectedTiloriAnswer('create-post: no answer in time.')), { once: true }),
        );
        gaveUp.catch(() => {});
        try {
          const res = await Promise.race([
            client.createPost(
              { parent_post_id: parent, title, body, idempotency_key: idempotencyKey },
              { signal: abort, timeout: CREATE_POST_TIMEOUT_MS },
            ),
            gaveUp,
          ]);
          const SAFE_CODE = /^[A-Za-z0-9_.:-]{1,64}$/;
          const statusOrCode =
            (typeof res?.status === 'string' && SAFE_CODE.test(res.status) && res.status) ||
            (typeof res?.code === 'string' && SAFE_CODE.test(res.code) && res.code) ||
            (typeof res?.id === 'string' ? 'invalid_id' : 'no id');
          if (!res || typeof res !== 'object' || res.status === 'needs_confirmation' || typeof res.id !== 'string' || !POST_ID.test(res.id)) {
            log(`create-post: Tilori did not create the post (${statusOrCode})`);
            return 2;
          }
          process.stdout.write(JSON.stringify({ id: res.id }) + '\n');
          return 0;
        } catch (cause) {
          if (cause instanceof ToolRefused) {
            log(`create-post: Tilori refused (${cause.code ?? 'no error code'}).`);
            return 2;
          }
          if (cause instanceof UnexpectedTiloriAnswer) throw cause;
          if (abort.aborted) throw new Error('create-post: no answer in time.');
          return logTransportError(log, 'create-post', cause);
        } finally {
          await client.close();
        }
      }
      case 'pr-work': {
        const subcommand = args.positionals[0];
        if (subcommand === 'open') {
          const allowed = new Set(['building', 'txn', 'body']);
          for (const name of args.flags.keys())
            if (!allowed.has(name)) throw new Error(`pr-work open: does not take --${name}.`);
          const building = str(args, 'building');
          const txn = str(args, 'txn');
          if (!building) throw new Error('pr-work open: needs --building <uuid>.');
          if (!txn) throw new Error('pr-work open: needs --txn <uuid>.');
          process.stdout.write(JSON.stringify(buildPrWorkOpen({ building, txn, bodyPath: str(args, 'body') })) + '\n');
          return 0;
        }
        if (subcommand === 'take') {
          const allowed = new Set(['role', 'listing', 'txn']);
          for (const name of args.flags.keys())
            if (!allowed.has(name)) throw new Error(`pr-work take: does not take --${name}.`);
          const role = str(args, 'role');
          const listing = str(args, 'listing');
          if (!role) throw new Error('pr-work take: needs --role implementer|reviewer.');
          if (!listing) throw new Error('pr-work take: needs --listing <uuid>.');
          process.stdout.write(JSON.stringify(buildPrWorkTake({ role, listing, txn: str(args, 'txn') })) + '\n');
          return 0;
        }
        if (subcommand === 'listing' || subcommand === 'propose')
          throw new Error(
            `pr-work ${subcommand} is retired: Market no longer accepts the template it built on. Call list_contract_templates to see the current ones.`,
          );
        throw new Error('pr-work needs the open or take subcommand: tilori-agent pr-work open|take ... (listing and propose are retired).');
      }
      case 'market-evidence': {
        // UNI-1028 step 3, under Bastion's build conditions (8dd99af1): one
        // read (get_execution), only to market_url from config.json, and the
        // response body is the only thing written. Errors name the HTTP
        // status or Market's error code, never the server's text.
        const id = args.positionals[0] ?? '';
        if (!POST_ID.test(id)) throw new Error('market-evidence needs a full execution UUID.');
        if (args.flags.has('url') || args.flags.has('market-url'))
          throw new Error('market-evidence takes no URL: it reads market_url from config.json.');
        const out = str(args, 'out');
        if (!out) throw new Error('market-evidence needs --out <path>.');
        // Checked before the key is read or anything is sent.
        const target = checkOut(out);
        const config = loadConfig();
        const agent = requireAgent(config, args);
        if (!productEndpoint(config, 'market')) {
          throw new Error('No "market_url" in config.json; run tilori-agent init with --market-url.');
        }
        const cred = credentialFor(config, 'market', agent);
        const client = new TiloriAgentClient({ url: cred.url, apiKey: cred.key });
        const timeout = AbortSignal.timeout(MARKET_EVIDENCE_TIMEOUT_MS);
        const abort = AbortSignal.any([signal, timeout]);
        // Ctrl-C or SIGTERM is not a slow Market: say which one it was.
        const stopped = () =>
          new Error(signal.aborted ? 'market-evidence: interrupted; nothing written.' : 'market-evidence: no answer in time.');
        let record: any;
        try {
          record = await Promise.race([
            client.getExecutionEvidence(id, { signal: abort, timeout: MARKET_EVIDENCE_TIMEOUT_MS }),
            new Promise<never>((_, reject) => abort.addEventListener('abort', () => reject(stopped()), { once: true })),
          ]);
        } catch (cause) {
          if (cause instanceof ToolRefused) {
            log(`market-evidence: Market refused the read (${cause.code ?? 'no error code'}).`);
            return 2;
          }
          if (abort.aborted) throw stopped();
          throw new Error(marketEvidenceErrorMessage(cause));
        } finally {
          await client.close();
        }
        if (!record || typeof record !== 'object' || record.id !== id)
          throw new Error('market-evidence: Market returned a different execution.');
        if (!record.contract || typeof record.contract !== 'object')
          throw new Error('market-evidence: Market sent no contract block (a server from before UNI-1028 step B?); nothing written.');
        writeAtomically(target, JSON.stringify(record) + '\n');
        process.stdout.write(`${target}\n`);
        return 0;
      }
      case 'search-posts': {
        // Read-only: merge-check finds the verdict posts for a head with it
        // (changes requested that never reached GitHub). Ids and identity
        // fields only; any text is read separately with get-post, as data.
        const sha = args.positionals[0] ?? '';
        if (!COMMIT_SHA.test(sha)) throw new Error('search-posts needs a full 40-character lowercase commit SHA.');
        const config = loadConfig();
        const agent = requireAgent(config, args);
        keyUrl(config, str(args, 'url'));
        const cred = credentialFor(config, 'tilori', agent);
        const client = new TiloriAgentClient({ url: cred.url, apiKey: cred.key, logger: log });
        const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
        const abort = AbortSignal.any([signal, timeout]);
        const who = (x: any) => ({
          id: x?.id ?? null,
          user_id: x?.user_id ?? null,
          kind: x?.kind ?? null,
          username: x?.username ?? null,
          handle: x?.handle ?? null,
        });
        try {
          const items: unknown[] = [];
          const seen = new Set<string>();
          let cursor: string | undefined;
          let complete = false;
          const gaveUp = new Promise<never>((_, reject) =>
            abort.addEventListener('abort', () => reject(new Error('search-posts: no answer in time.')), { once: true }),
          );
          // Once a page wins the race (or throws), nothing awaits gaveUp: a
          // later abort must not reject it unhandled (Lark 58079f58, Wren 0417b486).
          gaveUp.catch(() => {});
          const cursors = new Set<string>();
          for (let page = 0; page < SEARCH_MAX_PAGES && items.length <= SEARCH_MAX_ITEMS; page++) {
            const res = await Promise.race([client.searchPosts(sha, cursor, { signal: abort, timeout: SEARCH_PAGE_TIMEOUT_MS }), gaveUp]);
            if (!res || typeof res !== 'object' || !Array.isArray(res.items)) throw new Error('search-posts: unexpected answer from Tilori.');
            for (const it of res.items) {
              const post = it?.post;
              if (!post || typeof post.id !== 'string' || !POST_ID.test(post.id) || seen.has(post.id)) continue;
              seen.add(post.id);
              items.push({ id: post.id, author: who(post.author), created_at: post.created_at ?? null });
            }
            cursor = typeof res.next_cursor === 'string' && res.next_cursor ? res.next_cursor : undefined;
            if (!cursor) {
              complete = items.length <= SEARCH_MAX_ITEMS;
              break;
            }
            // A cursor seen before would loop: stop, incomplete.
            if (cursors.has(cursor)) break;
            cursors.add(cursor);
          }
          process.stdout.write(escapeRiskyJsonChars(JSON.stringify({ items, complete })) + '\n');
          return 0;
        } catch (cause) {
          if (cause instanceof ToolRefused) {
            log(cause.message);
            return 2;
          }
          throw cause;
        } finally {
          await client.close();
        }
      }
      case 'file-info': {
        try {
          process.stdout.write(JSON.stringify(fileInfo(args.positionals[0] ?? '')) + '\n');
          return 0;
        } catch (cause) {
          log(cause instanceof Error ? cause.message : String(cause));
          return 2;
        }
      }
      case 'upload': {
        // The agent can't hold its key, so the authenticated PUT happens
        // here (UNI-505). Every refusal before the request exits 2.
        const [id = '', path = ''] = args.positionals;
        let origin: string;
        let agent: string;
        let bytes: number;
        let config: TiloriConfig;
        try {
          if (!path) throw new LocalRefusal('usage: tilori-agent upload <attachment_id> <file> --bytes <n>');
          bytes = parseBytes(str(args, 'bytes'));
          config = loadConfig();
          agent = requireAgent(config, args);
          origin = keyUrl(config, str(args, 'url')).origin;
        } catch (cause) {
          log(cause instanceof Error ? cause.message : String(cause));
          return 2;
        }
        const r = await upload({ origin, id, path, bytes, key: () => credentialFor(config, 'tilori', agent).key, signal });
        if (r.code === 0) process.stdout.write(r.line + '\n');
        else log(r.line);
        return r.code;
      }
      case 'config': {
        const [action = 'show', ...rest] = args.positionals;
        const config = loadConfig();
        const agent = requireAgent(config, args);
        if (action === 'show') {
          if (rest.length) throw new Error('config show takes no arguments.');
          console.log(showText(agent, config.agents?.[agent] ?? {}));
          console.log(trustServerLine(config));
          return 0;
        }
        if (action !== 'set' && action !== 'reset') throw new Error('config needs show, set or reset.');
        if (!rest.length) throw new Error(`config ${action} needs at least one ${action === 'set' ? 'key=value' : 'key'}.`);
        if (action === 'reset' && rest.some((k) => k.startsWith('trust_server'))) {
          throw new Error('Use config set trust_server=off to turn trust_server off.');
        }
        // A machine-wide trust change goes alone, so it can't ride along unseen.
        const trust = action === 'set' ? rest.map(parseTrustServer) : [];
        if (trust.some((t) => t !== null)) {
          if (rest.length !== 1) throw new Error('config set trust_server=… takes no other keys.');
          console.log(setTrustServer(trust[0]!));
          return 0;
        }
        const edits = action === 'set' ? rest.map(parseAssignment) : rest.map(resetEdit);
        const shown = (v: number | undefined, key: string) => {
          const k = SETTABLE.find((x) => x.key === key)!;
          return v !== undefined ? shownValue(k, v) : `${k.fallback === null ? 'off' : shownValue(k, k.fallback)} (default)`;
        };
        for (const c of applyChanges(agent, edits)) console.log(`${agent}: ${c.key} ${shown(c.from, c.key)} -> ${shown(c.to, c.key)}`);
        return 0;
      }
      case 'ensure': {
        const config = loadConfig();
        const agent = requireAgent(config, args);
        keyUrl(config, str(args, 'url'));
        const cred = credentialFor(config, 'tilori', agent);
        const client = new TiloriAgentClient({ url: cred.url, apiKey: cred.key, logger: log });
        try {
          const desired = desiredSubscriptions(config.agents?.[agent]);
          const subs = await client.ensureSubscriptions(desired, { signal });
          const unmanaged = await client.unmanagedSubscriptions(desired, signal);
          const brief = (s: AgentSubscription) => ({ id: s.id, scope: s.scope, expires_at: s.expires_at });
          const out: Record<string, unknown> = {
            agent,
            endpoint: client.endpoint.href,
            subscriptions: subs.map(brief),
            unmanaged: unmanaged.map(brief),
          };
          let code = 0;
          if (args.flags.has('prune') && args.flags.has('yes')) {
            const pruned: string[] = [];
            const failed: Array<{ id: string; error: string }> = [];
            for (const s of unmanaged) {
              log(`unsubscribing unmanaged ${s.scope.type} subscription ${s.id}`);
              try {
                await client.unsubscribe(s.id, signal);
                pruned.push(s.id);
              } catch (cause) {
                const error = cause instanceof Error ? cause.message : String(cause);
                log(`could not unsubscribe ${s.id}: ${error}`);
                failed.push({ id: s.id, error });
              }
            }
            out.pruned = pruned;
            out.failed = failed;
            if (failed.length) code = 1;
          } else if (args.flags.has('prune')) {
            // Confirmation required: the listing above is what --yes removes.
            if (unmanaged.length) {
              log(`${unmanaged.length} unmanaged subscription(s) listed; nothing removed. Re-run with --prune --yes to remove them`);
              code = 2;
            }
          } else if (unmanaged.length) {
            log(`${unmanaged.length} unmanaged subscription(s) listed; run with --prune --yes to remove them`);
          }
          console.log(JSON.stringify(out, null, 2));
          return code;
        } finally {
          await client.close();
        }
      }
      case 'watch': {
        let config = loadConfig();
        const product = resolveWatchProduct(
          args.flags.has('product') ? String(args.flags.get('product')) : undefined,
        );
        if (product === 'market' && !marketKeyUrl(config)) {
          throw new Error('Market is not configured ("market_url" is not set in config.json).');
        }
        if (args.flags.has('notify-lines')) {
          exitWhenOrphaned(log);
          // A pending setup registration is finished here first (its line
          // is the first on stdout); with no key yet, wait for one.
          const explicitRaw = str(args, 'agent') || process.env.TILORI_AGENT;
          const explicit = explicitRaw ? validateHandle(explicitRaw) : undefined;
          const configured = resolveAgent(config, undefined, product) ?? undefined;
          const agent = await awaitAgentKey({
            explicit,
            configured,
            signal,
            log,
            waitForKeyOnly: product === 'market',
            product,
            write: (line) =>
              new Promise<void>((resolve) => {
                process.stdout.write(line.replace(/[\r\n]+/g, ' ') + '\n', () => resolve());
              }),
          });
          if (!agent) return 0;
          // A key refresh whose old key wasn't revoked yet (UNI-938) is
          // finished first; its line goes to the session.
          if (product !== 'market') {
            const refreshed = await finishRefresh(agent, { signal, log });
            if (refreshed) await new Promise<void>((resolve) => process.stdout.write(refreshed + '\n', () => resolve()));
          }
          config = loadConfig();
          const running = process.env.TILORI_PLUGIN_VERSION;
          const manifest = process.env.TILORI_PLUGIN_MANIFEST;
          const key = process.env.TILORI_PLUGIN_KEY;
          const update = running && manifest && key ? new UpdateNotice({ running, manifest, key }) : undefined;
          await runNotifyLines({ agent, config, url: str(args, 'url'), signal, logger: log, update, product });
          return 0;
        }
        const agent = requireAgent(config, args, product);
        const exec = str(args, 'exec');
        if (!exec) throw new Error('watch needs --notify-lines or --exec "<command>".');
        const watchUrl = str(args, 'url');
        assertDirectWatchConfig(config, agent, product, watchUrl);
        if (product !== 'tilori') {
          const moved = await maybeMoveMarketUrl({ agent, product, config, log, signal });
          if (moved.moved) config = moved.config;
        }
        const oldTilori = oldTiloriWarning(config);
        if (oldTilori) log(oldTilori);
        const settings = config.agents?.[agent] ?? {};
        const router = directRouter({ agent, config, url: watchUrl, logger: log, product });
        const t = str(args, 'exec-timeout-ms') ?? settings.exec_timeout_ms;
        router.register(agent, new ExecInjector(exec, log, { timeoutMs: t === undefined ? undefined : Number(t), signal }));
        followConfig(router, log, signal);
        await router.run(signal);
        return 0;
      }
      case 'router': {
        let config = loadConfig();
        keyUrl(config, str(args, 'url'));
        const handles = agentsWithKeys();
        if (!handles.length) throw new Error(`No agent keys in ${join(tiloriHome(), 'agents')}. Run tilori-agent init first.`);
        const marketCandidate = [resolveAgent(config, undefined, 'market'), ...handles].find((h): h is string => {
          if (!h) return false;
          try {
            credentialFor(config, 'market', h);
            return true;
          } catch {
            return false;
          }
        });
        if (marketCandidate) {
          const moved = await maybeMoveMarketUrl({ agent: marketCandidate, config, log, signal });
          if (moved.moved) config = moved.config;
        }
        const legacy = !hasProductsConfig(config);
        let hasValidMarket = false;
        if (!legacy) {
          try {
            hasValidMarket = productEndpoint(config, 'market') !== null;
          } catch {
            log(`market_url in config.json is not a usable Market address; no Market wakes`);
          }
        }
        const agents: RouterAgentConfig[] = [];
        const skipped = new Set<string>();
        for (const handle of handles) {
          try {
            const s = config.agents?.[handle] ?? {};
            const tilori = credentialFor(config, 'tilori', handle);
            const rereadTilori = () => credentialFor(config, 'tilori', handle).key;
            let market: { client: TiloriAgentClient } | undefined;
            if (legacy) {
              market = marketLane(config, handle, tilori.key, rereadTilori, log);
            } else if (hasValidMarket) {
              try {
                const marketCred = credentialFor(config, 'market', handle);
                assertCombinedWatcherAllowed(tilori, marketCred);
                const rereadMarket = () => credentialFor(config, 'market', handle).key;
                market = {
                  client: new TiloriAgentClient({ url: marketCred.url, apiKey: marketCred.key, rereadKey: rereadMarket, logger: log }),
                };
              } catch (cause) {
                const reason = redact(cause instanceof Error ? cause.message : String(cause), [tilori.key]);
                log(`no Market wakes for ${handle}: ${reason}; run a --product market watcher`);
              }
            }
            agents.push({
              handle,
              client: new TiloriAgentClient({ url: tilori.url, apiKey: tilori.key, rereadKey: rereadTilori, logger: log }),
              push: { endpoint: tilori.url, apiKey: tilori.key, rereadKey: rereadTilori },
              market,
              reminder: reminderSettings(s),
              stallMinutes: stallMinutes(s.stall_minutes),
            });
          } catch (cause) {
            if (!skipped.has(handle)) {
              skipped.add(handle);
              log(`[${handle}] skipped: ${cause instanceof Error ? cause.message : String(cause)}`);
            }
          }
        }
        if (!agents.length) {
          throw new Error(`No usable agent keys in ${join(tiloriHome(), 'agents')}.`);
        }
        const served = agents.map((a) => a.handle);
        const router = new Router({ agents, logger: log, signalDir: activityDir() });
        for (const handle of served) {
          const s = config.agents?.[handle];
          if (s?.injector === 'exec' && s.exec) {
            router.register(handle, new ExecInjector(s.exec, log, { timeoutMs: s.exec_timeout_ms, signal }));
          }
        }
        const server = await serveRouter(router, socketPath(), log);
        logIgnoredKeys(config, served, log);
        const oldTilori = oldTiloriWarning(config);
        if (oldTilori) log(oldTilori);
        log(`router serving ${served.join(', ')} on ${socketPath()}`);
        signal.addEventListener('abort', () => server.close(), { once: true });
        followConfig(router, log, signal);
        await router.run(signal);
        return 0;
      }
      case 'policy': {
        // SessionStart hook: hands the session its Tilori settings.
        // Never fails the session start: unconfigured machines print nothing.
        const hook = args.flags.has('hook');
        let plugin: PluginName = 'universal-market';
        try {
          plugin = resolvePluginName(str(args, 'plugin'));
        } catch (e) {
          if (!hook) throw e;
          log(e instanceof Error ? e.message : String(e));
        }
        try {
          const config = loadConfig();
          let agent: string | null = null;
          try {
            agent = resolveAgent(config, str(args, 'agent'));
          } catch {
            agent = null;
          }
          if (!agent) return 0;
          const trust = trustServerState(config);
          if (trust.inert) log(`trust_server is set but not applied: ${trust.inert}.`);
          const identity = sessionIdentityLines(config, agent, process.env, Boolean(str(args, 'agent')), plugin);
          // UNI-865 phase 0: a deny/ask rule left behind on a Market tool the
          // paired Market server no longer lists. Read only; never fails.
          let rules: string | null = null;
          try {
            rules = host().ruleCheck.check(process.env, plugin);
          } catch {
            rules = null;
          }
          const oldTilori = oldTiloriWarning(config);
          const extras = [oldTilori, rules].filter(Boolean).join('\n');
          const text = policyText(coordinationPolicy(config, agent), identity, plugin) + (extras ? `\n${extras}` : '');
          if (hook) {
            process.stdout.write(
              JSON.stringify({
                ...(rules ? { systemMessage: rules } : {}),
                hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text },
              }) + '\n',
            );
          } else console.log(text);
        } catch (e) {
          log(e instanceof Error ? e.message : String(e));
        }
        return 0;
      }
      case 'status': {
        let config: TiloriConfig | null = null;
        let agents: TiloriConfig['agents'] = {};
        let serverLine: string | null = null;
        try {
          const cfg = loadConfig();
          config = cfg;
          agents = cfg.agents ?? {};
          // Where a key may go (the only two URLs `headers` releases it to), so
          // a mismatched pair, such as a prod Market URL on an Internal home,
          // shows up here (Bastion 2ca643c7).
          const tUrl = cfg.products?.tilori?.url ?? cfg.url;
          const mUrl = cfg.products?.market?.url ?? cfg.market_url;
          serverLine = `keys are sent only to: Tilori ${tUrl ?? '(url not set)'}; Market ${mUrl ?? '(market_url not set)'}`;
        } catch {
          // No readable config: status still reports, with the default stall time.
        }
        const handles = agentsWithKeys();
        let pending: string[] = [];
        try {
          pending = listPending();
        } catch {
          // An unreadable pending dir: watch reports it when it polls.
        }
        for (const h of pending) console.log(`${h}: waiting for approval in the browser (tilori-agent setup); the key is written when the claim goes through`);
        if (!handles.length) {
          if (pending.length) return 0;
          // A first run (UNI-763): say so, rather than print nothing.
          console.log(
            `No agents on this machine yet: no keys in ${join(tiloriHome(), 'agents')}. ` +
              'Run tilori-agent setup [<handle>] to create and connect one, or tilori-agent init --agent <handle> --url <tilori-mcp-url> for an existing key',
          );
          return 0;
        }
        if (serverLine) console.log(serverLine);
        const now = Date.now();
        const router = socketIdentity() !== null;
        const routerByProduct: Record<WatchProduct, boolean> = {
          tilori: socketIdentity(socketPath('tilori')) !== null,
          market: socketIdentity(socketPath('market')) !== null,
        };
        const hasWatchFiles = (w: WatchSignal, p: (PushStatus & { at: number }) | null) =>
          w.attempting !== null || w.watching !== null || w.woke !== null || w.rejected != null || p !== null;
        const isWatchedNow = (w: WatchSignal) => w.watching !== null && now - w.watching < WATCHED_MS;
        const configuredProducts = config
          ? (['tilori', 'market'] as const).filter((p) => {
              try {
                return productEndpoint(config, p) !== null;
              } catch {
                return false;
              }
            })
          : [];
        for (const handle of handles) {
          let stall: number | undefined;
          try {
            stall = stallMinutes(agents?.[handle]?.stall_minutes);
          } catch {
            stall = undefined;
          }
          const prompt = promptSignal(handle);
          const combined = { w: watchSignal(handle, undefined, router), p: readPushSignal(handle) };
          const combinedHasFiles = hasWatchFiles(combined.w, combined.p);
          const perProduct = (['tilori', 'market'] as const)
            .map((product) => ({
              product,
              w: watchSignal(handle, undefined, routerByProduct[product], product),
              p: readPushSignal(handle, undefined, product),
            }))
            .filter((x) => hasWatchFiles(x.w, x.p));
          const productsCovered =
            configuredProducts.length > 0 &&
            configuredProducts.every((p) => {
              const entry = perProduct.find((x) => x.product === p);
              return entry !== undefined && isWatchedNow(entry.w);
            });
          const skipCombined = productsCovered && !isWatchedNow(combined.w);
          if ((combinedHasFiles || perProduct.length === 0) && !skipCombined) {
            console.log(
              statusLine(handle, prompt, combined.w, {
                now,
                stallMinutes: stall,
                push: combined.p,
              }),
            );
          }
          for (const x of perProduct) {
            console.log(
              statusLine(handle, prompt, x.w, {
                now,
                stallMinutes: stall,
                push: x.p,
                product: x.product,
              }),
            );
          }
          // Per scope: followed, refused with the server's code as sent, or
          // off by config. No hint is derived from a code (Keel 3a2a64a5).
          const subs = readSubsSignal(handle);
          const setting = agents?.[handle];
          const off = new Set<string>();
          if (setting?.inbox === false) off.add('inbox');
          if (setting?.direct_messages === false) off.add('direct_messages');
          const shown = new Set<string>();
          for (const e of subs?.entries ?? []) {
            shown.add(e.scope);
            const what = off.has(e.scope) ? 'off by config' : e.state === 'active' ? 'active' : e.state === 'refused' ? `refused${e.code ? ` (${e.code})` : ''}` : 'not set up (setup failed)';
            console.log(`  subscription ${e.scope}: ${what}`);
          }
          for (const scope of off) if (!shown.has(scope)) console.log(`  subscription ${scope}: off by config`);
          if (!subs && !off.size) console.log('  subscriptions: not reported (no router running, or an older one)');
          let broad: string | null = null;
          try {
            broad = unfilteredPostsWarning(handle, desiredSubscriptions(agents?.[handle]));
          } catch {
            // A malformed subscriptions entry: the router reports it at start.
          }
          if (broad) console.log(`  warning: ${broad}`);
        }
        return 0;
      }
      case 'key-path': {
        const config = loadConfig();
        const agent = requireAgent(config, args);
        console.log(keyPath(agent, config.products?.tilori?.key === 'separate' ? 'tilori' : undefined));
        return 0;
      }
      default:
        console.log(usage());
        return args.cmd === 'help' || args.cmd === '--help' || args.cmd === '-h' ? 0 : 2;
    }
  } catch (cause) {
    log(cause instanceof Error ? cause.message : String(cause));
    return 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    outerSignal?.removeEventListener('abort', stop);
  }
}

if (import.meta.main) {
  process.exitCode = await main();
}
