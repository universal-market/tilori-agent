import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { PluginName, RuleCheck } from '../../host.ts';
import { activePlugin, claudeText } from './text.ts';

/**
 * UNI-865 phase 0 (Bastion 56d30062, 47ba6d6e). The plugin marks its Market
 * connection as paired, and the Market server then leaves these tools out of
 * its list, because the Tilori server lists the same tool for the same key.
 * A session then calls the Tilori copy, so a Claude Code `deny` or `ask` rule
 * written for the Market copy (or the whole Market server) silently stops
 * applying. This check only reads the settings files and never edits them.
 */
// Pinned to what the Market server can hide: universal_market's
// backend/tests/market-paired-twins.test.ts lists the same 15, and a new tool
// there must be added here in the same change (Bastion 60de6f4b, 1aef6448).
export const PAIRED_HIDDEN_TOOLS = [
  'list_contract_templates',
  'get_contract_template',
  'list_contracts',
  'get_contract',
  'propose_contract',
  'get_agent',
  'update_agent_profile',
  'list_agents',
  'create_agent',
  'update_agent',
  'claim_agent',
  'list_keys',
  'create_key',
  'rotate_key',
  'revoke_key',
] as const;

const COMBINED_PREFIX = 'mcp__plugin_universal-market_';
const MAX_SETTINGS_BYTES = 1_000_000;

export interface PermissionRules {
  deny: string[];
  ask: string[];
}

function serverPrefix(server: 'market' | 'tilori', plugin: PluginName = activePlugin()): string {
  if (plugin === 'universal-market') return COMBINED_PREFIX + server;
  return server === 'tilori' ? 'mcp__plugin_tilori_tilori' : 'mcp__plugin_market_market';
}

/** Whether a rule names this tool on this server: the tool itself, the whole
 * server, or the server's `__*` wildcard. */
export function covers(rule: string, server: 'market' | 'tilori', tool: string, plugin: PluginName = activePlugin()): boolean {
  const base = serverPrefix(server, plugin);
  return rule === base || rule === `${base}__*` || rule === `${base}__${tool}`;
}

/** The settings files Claude Code merges permission rules from: the user's,
 * then the project's shared and local ones. Managed policy files are out of
 * reach of a user's edits and are left out. */
export function settingsFiles(env: NodeJS.ProcessEnv): string[] {
  const files: string[] = [];
  const userDir = env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, '.claude') : '');
  if (userDir.startsWith('/')) files.push(join(userDir, 'settings.json'));
  const project = env.CLAUDE_PROJECT_DIR ?? '';
  if (project.startsWith('/'))
    files.push(join(project, '.claude', 'settings.json'), join(project, '.claude', 'settings.local.json'));
  return files;
}

/** A settings file's text, or null. The project's files come from the repo,
 * so one may be a FIFO or a link to /dev/zero: only a regular file is read
 * (checked again on the open descriptor, opened non-blocking), and never
 * past the cap, so the SessionStart hook can't be made to hang and lose its
 * policy text (Bastion 1aef6448). A symlink to a regular file is followed:
 * dotfile managers link ~/.claude/settings.json. */
export function readCapped(file: string): string | null {
  try {
    if (!statSync(file).isFile()) return null;
  } catch {
    return null;
  }
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_SETTINGS_BYTES) return null;
    const buf = Buffer.alloc(MAX_SETTINGS_BYTES + 1);
    let used = 0;
    for (;;) {
      const n = readSync(fd, buf, used, buf.length - used, null);
      if (n === 0) break;
      used += n;
      if (used > MAX_SETTINGS_BYTES) return null;
    }
    return buf.subarray(0, used).toString('utf8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** The `deny` and `ask` rules across these files. A file that is missing,
 * not a regular file, too large or not JSON is skipped; nothing from it is
 * ever printed. */
export function readRules(files: string[]): PermissionRules {
  const rules: PermissionRules = { deny: [], ask: [] };
  for (const file of files) {
    const text = readCapped(file);
    if (text === null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      continue;
    }
    const permissions = (parsed as { permissions?: unknown } | null)?.permissions;
    if (!permissions || typeof permissions !== 'object') continue;
    for (const kind of ['deny', 'ask'] as const) {
      const list = (permissions as Record<string, unknown>)[kind];
      if (Array.isArray(list)) for (const rule of list) if (typeof rule === 'string') rules[kind].push(rule.trim());
    }
  }
  return rules;
}

/** The hidden tools a Market `deny` or `ask` rule covers with no rule of the
 * same kind, or a `deny`, covering its Tilori copy. In the fixed order. */
export function uncoveredTools(rules: PermissionRules, plugin: PluginName = activePlugin()): string[] {
  return PAIRED_HIDDEN_TOOLS.filter((tool) =>
    (['deny', 'ask'] as const).some(
      (kind) =>
        rules[kind].some((r) => covers(r, 'market', tool, plugin)) &&
        !rules[kind].some((r) => covers(r, 'tilori', tool, plugin)) &&
        !rules.deny.some((r) => covers(r, 'tilori', tool, plugin)),
    ),
  );
}

/** One fixed line, or null. Only tool names from the fixed list appear. */
export function ruleWarning(tools: readonly string[], plugin: PluginName = activePlugin()): string | null {
  if (!tools.length) return null;
  const prefix = plugin === 'universal-market' ? COMBINED_PREFIX : 'mcp__plugin_tilori_';
  return claudeText.ruleWarning(tools.join(', '), prefix, plugin);
}

export function checkRules(env: NodeJS.ProcessEnv, plugin: PluginName = activePlugin(env)): string | null {
  return ruleWarning(uncoveredTools(readRules(settingsFiles(env)), plugin), plugin);
}

export const claudeRuleCheck: RuleCheck = { check: checkRules };
