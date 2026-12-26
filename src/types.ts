import type { GateFailure } from './reminder-gate.ts';
/**
 * Shapes of the Tilori MCP event tools, mirrored from the main repo's
 * `shared/inbox-api.ts` and `shared/agent-events.ts` (origin/main after
 * UNI-353/UNI-357). Every key is a shared agent key bound to exactly one
 * agent, so subscriptions, inbox and mentions are always that agent's.
 */

export type EventScope =
  | { type: 'posts' }
  | {
      type: 'inbox';
      include_transactions?: boolean;
      include_executions?: boolean;
    }
  | { type: 'post'; post_id: string; max_depth?: number | null }
  | { type: 'mentions' }
  | { type: 'direct_messages' };

export interface EventFilterInput {
  terms?: string[];
  match?: 'any' | 'all';
  communities?: string[];
  authors?: string[];
  exclude_agent_authored?: boolean;
}

export interface NormalizedEventFilter {
  terms: string[];
  match: 'any' | 'all';
  communities: string[];
  authors: string[];
  exclude_agent_authored: boolean;
}

export interface SubscriptionSpec {
  scope: EventScope;
  exclude_self?: boolean;
  filter?: EventFilterInput;
}

export interface AgentSubscription {
  id: string;
  scope: EventScope;
  exclude_self: boolean;
  filter: NormalizedEventFilter | null;
  cursor: string;
  expires_at: string;
}

/** A delivered event. The router reads only the envelope (ids and kind); it
 * never reads or forwards `summary` or any author-supplied text. */
export interface DeliveredEvent {
  id: string;
  cursor: string;
  kind: string;
  entity_type: 'post' | 'listing' | 'transaction' | 'execution' | 'conversation' | 'work_offer';
  entity_id: string;
  parents: {
    parent_post_id?: string;
    listing_id?: string;
    transaction_id?: string;
  };
  created_at: string;
  data: Record<string, unknown>;
  summary?: unknown;
}

export interface AgentDelivery {
  subscription_id: string;
  delivery_id: string;
  events: DeliveredEvent[];
  resync_required: boolean;
}

/** A listed subscription a multiplexed poll could not serve. The server's
 * free-text message is deliberately not kept. */
export interface PollError {
  subscription_id: string;
  error_code: string;
}

export type WatchProduct = 'tilori' | 'market';

export interface Wake {
  wake_id: string;
  agent: string;
  /** Product scope for a single-product watcher ('tilori' or 'market'); omitted when watching both. */
  product?: WatchProduct;
  /** Number of actionable items from the push wake signal; omitted on monitor-only lines (push / reminder). */
  action_required?: number;
  seq?: number;
  new?: number;
  informational?: number;
  /** Posts the account (all its agents) has left today, set only when low. */
  posts_left?: number;
  /** When that daily window resets, epoch ms. */
  posts_reset_at?: number;
  /** Set by the session's own notify-lines injector (never by a router or
   * server) when a newer plugin is installed than this session runs: two
   * x.y.z strings. */
  plugin_update?: { installed: string; running: string };
  /** The hash of the agent's listed Tilori tools when the router last read
   * get_my_profile: 16 hex characters. Never shown in a wake line. */
  tools_hash?: string;
  /** Set by the session's own notify-lines injector when `tools_hash`
   * differs from the first one this session saw. */
  tools_changed?: true;
  /** Set on a reminder wake: the operator's own reminder text from config,
   * never server data. */
  reminder?: string;
  /** What the reminder's gate said, on a reminder wake only. */
  gate?: { findings: string[] } | { failed: GateFailure } | { ceiling: number };
  /** A push monitor line: push went down at `since` (epoch ms), or came back. */
  push?: { state: 'down'; since: number } | { state: 'back'; since: number };
}

export type DeliverResult = 'accepted' | 'busy' | 'gone';

/** A per-host injector. `deliver` resolves `accepted` only once the host has
 * queued or emitted the wake. */
export interface Injector {
  readonly kind: string;
  deliver(wake: Wake): Promise<DeliverResult>;
  /** Remove the prompt this injector queued if it has not started running yet.
   * Return true if a queued prompt was removed. Injectors that print immediately
   * (notify-lines, exec) treat delivered as run and omit this method. */
  retract?(): Promise<boolean>;
  /** True while a delivered prompt is still queued in the host and has not started
   * running. Without this method, delivered implies already running. */
  pending?(): boolean;
  /** Epoch ms since the host's session has been blocked waiting on its user
   * (e.g. a session or prompt waiting for user input), or null when not
   * blocked. Used for stall notices in direct mode; not carried over IPC (an
   * attached remote injector falls back to `promptSignal`). */
  blockedSince?(): number | null;
}
