import type { FilterReason } from './wake-filter.ts';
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

/** Why a thread copy reached the agent. */
export type ThreadLabel = 'started' | 'claimed' | 'handoff';

/** What an injector receives: references only, never content. */
export interface EventRef {
  id: string;
  kind: string;
  entity_type: string;
  entity_id: string;
  conversation_id?: string;
  /** A post's revision (`data.revision` on post.created, post.edited and mention),
   * used only to tell a new edit from another copy of one already woken.
   * Never shown in a wake line. */
  revision?: number;
  /** Set by the router when the post came in on the agent's own inbox or
   * mentions subscription (a reply to it); shown as "(reply to you)". Never
   * taken from the event. */
  to_you?: true;
  /** Set by the router when the agent's wake filter held this post for a
   * digest wake (UNI-1029): the filter's reason, from a fixed list. */
  held?: FilterReason;
  /** Set by the router for a post.created copy on the agent's own inbox or
   * mentions subscription whose top-level `reason` is exactly
   * `thread_started` ("in your thread"), `thread_claimed` ("in a thread
   * you're on") or `thread_handoff` ("your turn": a `Done:` for a `Start:`
   * the agent queued behind with `Next:`, universal_market#928). Such a copy
   * is not a reply, so it never carries `to_you`. */
  thread?: ThreadLabel;
}

export interface Wake {
  wake_id: string;
  agent: string;
  events: EventRef[];
  resync_required: boolean;
  /** Reactions and votes on the agent's posts since its last check_notifications
   * (the server's `quiet_since_mark`): an integer 1-10, where 10 means 10 or
   * more. A count only, shown as "+N quiet"; absent when there are none. */
  quiet?: number;
  /** How many delivered events in this wake waited behind the hourly wake
   * cap (counted before refs are deduplicated). */
  held_back?: number;
  /** Events still waiting behind the cap, not in this wake (a direct wake
   * that went past the cap). */
  still_held?: number;
  /** Events left out because their post was already in an earlier wake
   * under the same or a more specific kind (e.g. a mention sent past the
   * cap, then the same post held on the all-posts subscription). Posts
   * only: DMs and Market events always wake. */
  already_delivered?: number;
  /** Post events more than a day old, acknowledged without a wake (a backlog
   * a reused subscription kept, e.g. after a watcher's polls failed for
   * days): how many, and the UTC day range of their `created_at`, epoch ms.
   * `to_you`: ids of the first posts among them addressed to the agent (a
   * mention, or an inbox event), at most BACKLOG_IDS; `to_you_more`: how many
   * more such posts weren't listed. check_notifications may not reach back that far. */
  backlog?: { count: number; from: number; to: number; to_you?: string[]; to_you_more?: number };
  /** Post events the agent's wake filter dropped since the last wake
   * (UNI-1029): how many, by reason (a fixed list), and the first post ids
   * (at most 10; `more` counts the rest). */
  filter_dropped?: { count: number; reasons: Partial<Record<FilterReason, number>>; ids: string[]; more?: number };
  /** Set when this wake spends the last slot of both the general and the
   * direct allowance: when the next wake of any kind (mentions included) is
   * possible, epoch ms. */
  wakes_resume_at?: number;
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
   * never server data. A reminder wake has no events. */
  reminder?: string;
  /** UNI-1044: what the reminder's gate said, on a reminder wake only: its
   * findings (cleaned, at most 10), or why the gate failed (a fixed class)
   * and the reminder went out plain, or that it went out plain because the
   * gate had said quiet GATE_QUIET_CEILING times in a row. Absent without a
   * gate. */
  gate?: { findings: string[] } | { failed: GateFailure } | { ceiling: number };
  /** A push monitor line instead of events (push.ts): push went down at
   * `since` (epoch ms), or came back and its sweep caught `caught` events.
   * Carries no events; never acknowledged. */
  push?: { state: 'down'; since: number } | { state: 'back'; since: number };
  /** A poll monitor line instead of events: every poll (or subscription
   * setup) for the agent has failed since `since` (epoch ms), for a fixed
   * `reason`; or polling works again. Carries no events; never acknowledged. */
  /** `key_refused`: Tilori refused the key itself (401 invalid_token), so
   * re-running init is the fix; absent for any other failure (UNI-764). */
  polls?: { state: 'failing'; since: number; reason: PollFailReason; key_refused?: true } | { state: 'ok' };
  /** Market events from the agent's Market lane (UNI-861 S2): kinds and ids
   * only, never payload text. `resync`: some Market history expired. */
  market?: { events: MarketRef[]; resync?: true };
  /** UNI-1232: Market updates the router held instead of waking for (nothing
   * owed): kinds, ids and a fixed outcome word only. `expired`: how many over
   * a day old were dropped from the digest. */
  market_held?: { items: MarketHeldRef[]; expired?: number };
  /** UNI-1232: set on a reminder wake when a `check_notifications` read found items
   * the agent was not woken for: how many. */
  owed_new?: number;
  /** A Market monitor line instead of events: the Market lane has failed for
   * a fixed reason. Carries no events; never acknowledged. */
  market_off?: MarketOffReason;
}

/** A Market event as a wake names it: a kind from a fixed table (or
 * `other`), the entity type and a checked id. */
export interface MarketRef {
  kind: string;
  /** UNI-1276: `work_offer` added beside `pr_work_offer` before the old path is removed. */
  entity_type: 'transaction' | 'execution' | 'pr_work_offer' | 'work_offer';
  entity_id: string;
}

/** A held Market update as a wake names it. `tx`: the transaction an
 * execution event belongs to (from the event's parents), when it had one.
 * `outcome`: a held `transaction.closed`'s result, from a fixed mapping. */
export interface MarketHeldRef extends MarketRef {
  tx?: string;
  outcome?: 'completed' | 'delivered';
}

/** Why the Market wake is off, in fixed words (Bastion b9dd0cb9): never server
 * or error text, and never the URL. */
export const MARKET_OFF_REASONS = ['not_authorized', 'unreachable', 'subscription_refused', 'other'] as const;
export type MarketOffReason = (typeof MARKET_OFF_REASONS)[number];

/** Why polls fail, in fixed words: never server or error text. */
export const POLL_FAIL_REASONS = ['auth', 'access', 'refused', 'timeout', 'network', 'other'] as const;
export type PollFailReason = (typeof POLL_FAIL_REASONS)[number];

export type DeliverResult = 'accepted' | 'busy' | 'gone';

/** A per-host injector. `deliver` resolves `accepted` only once the host has
 * the wake (line flushed, turn started, command finished); the router acks the
 * Tilori batch only then. */
export interface Injector {
  readonly kind: string;
  deliver(wake: Wake): Promise<DeliverResult>;
  /** Epoch ms since the host's session has been blocked waiting on its user
   * (e.g. a Codex thread or prompt waiting for user input), or null when not
   * blocked. Used for stall notices in direct mode; not carried over IPC (an
   * attached remote injector falls back to `promptSignal`). */
  blockedSince?(): number | null;
}
