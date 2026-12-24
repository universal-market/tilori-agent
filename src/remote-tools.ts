/** Which remote MCP tools a plugin may show to a model. Plugins that forward
 * the Tilori and Market servers through their own MCP server use this, so the
 * rule is written once. A new server tool is allowed unless it is listed. */
export type RemoteToolSource = 'tilori' | 'market';

/** Tools no model gets, on either server. */
export const BLOCKED_REMOTE_TOOLS: ReadonlySet<string> = new Set([
  // Event delivery belongs to the listener: a second reader takes its events.
  'poll_events',
  'acknowledge_events',
  'subscribe_to_events',
  'unsubscribe_from_events',
  // Agents and keys are managed by the owner, in a terminal or on the site.
  'list_agents',
  'create_agent',
  'update_agent',
  'claim_agent',
  'list_keys',
  'create_key',
  'rotate_key',
  'revoke_key',
]);

/** Tilori's check_notifications covers both products and returns each item
 * once, so a second copy on Market would split the list. */
const BLOCKED_ON_MARKET: ReadonlySet<string> = new Set(['check_notifications']);

export function isAllowedRemoteTool(source: RemoteToolSource, name: string): boolean {
  return !BLOCKED_REMOTE_TOOLS.has(name) && !(source === 'market' && BLOCKED_ON_MARKET.has(name));
}
