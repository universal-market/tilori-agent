import { randomUUID } from 'node:crypto';
import { TiloriAgentClient, type McpToolCaller } from '../src/client.ts';
import { normalizeFilter, normalizeScope } from '../src/config.ts';
import type { PushOptions, PushResource } from '../src/push.ts';
import type { AgentDelivery, AgentSubscription, DeliveredEvent } from '../src/types.ts';


/** An in-memory push gateway for one agent: answers POST /stream-ticket and
 * serves one SSE stream per open. `FakeTilori.push` emits a frame here for
 * the subscription it queued a batch on (tagged "market" for the Market
 * fake), so a Router built with `options()` is woken as in production. */
export class FakeGateway {
  /** Each stream-ticket request: its body (undefined when none). */
  tickets: Array<{ body: string | undefined }> = [];
  /** Headers received on each SSE stream open (including Last-Event-ID). */
  streamHeaders: Array<Record<string, string>> = [];
  lastEventIds: Array<string | undefined> = [];
  opens = 0;
  /** Mints answer this status while set (e.g. 503 for an outage). */
  mintStatus: number | null = null;
  /** Optional JSON body returned when `mintStatus` is set. */
  mintBody: unknown = undefined;
  /** Events stream opens answer this status while set (e.g. 404). */
  openStatus: number | null = null;
  /** Optional JSON body returned when `openStatus` is set. */
  openBody: unknown = undefined;
  private ctls = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private enc = new TextEncoder();

  get open(): number {
    return this.ctls.size;
  }

  options(extra: Partial<PushOptions> = {}): PushOptions {
    const f = (async (input: any, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/stream-ticket')) {
        this.tickets.push({ body: typeof init?.body === 'string' ? init.body : undefined });
        if (this.mintStatus !== null) {
          return this.mintBody !== undefined
            ? Response.json(this.mintBody, { status: this.mintStatus })
            : new Response('no', { status: this.mintStatus });
        }
        return Response.json({ ticket: 'tst_' + 'A'.repeat(42) + 'g', events_url: 'http://127.0.0.1:2/v1/events', expires_at: Date.now() + 60_000 });
      }
      this.opens++;
      const headers: Record<string, string> = {};
      if (init?.headers) {
        for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
          headers[k.toLowerCase()] = String(v);
        }
      }
      this.streamHeaders.push(headers);
      this.lastEventIds.push(headers['last-event-id']);
      if (this.openStatus !== null) {
        return this.openBody !== undefined
          ? Response.json(this.openBody, { status: this.openStatus })
          : new Response('no', { status: this.openStatus });
      }
      let ctl!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start: (c) => void (ctl = c),
        cancel: () => void this.ctls.delete(ctl),
      });
      this.ctls.add(ctl);
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    return { endpoint: new URL('http://127.0.0.1:1/mcp/tilori/v1'), apiKey: 'test-key-123456', fetch: f, random: () => 0.5, ...extra };
  }

  /** Send a legacy events frame (kept for any low-level framing tests). */
  emit(subscriptionId: string, resource?: PushResource) {
    const frame = { subscriptionId, deliveryId: randomUUID(), events: [], ...(resource ? { resource } : {}) };
    this.write(`event: events\ndata: ${JSON.stringify(frame)}\n\n`);
  }

  /** Send a wake SSE frame to every open stream. */
  emitWake(
    signal: { type?: string; seq: number; action_required: number; new: number; informational: number; retracted?: 1 },
    id?: string,
  ) {
    const payload = { type: 'wake', ...signal };
    const frameId =
      id ?? `wake:${payload.seq}:${payload.action_required}:${payload.new}:${payload.informational}:${payload.retracted ?? 0}`;
    this.write(`id: ${frameId}\nevent: wake\ndata: ${JSON.stringify(payload)}\n\n`);
  }

  write(text: string) {
    for (const c of this.ctls) {
      try {
        c.enqueue(this.enc.encode(text));
      } catch {
        this.ctls.delete(c);
      }
    }
  }

  /** End every open stream, as a dropped connection does. */
  drop() {
    for (const c of this.ctls) {
      try {
        c.close();
      } catch {}
    }
    this.ctls.clear();
  }
}

/** In-memory stand-in for one agent's Tilori event tools. Like the real
 * server, poll_events re-serves the same batch until it is acknowledged. */
export class FakeTilori implements McpToolCaller {
  /** The push gateway a Router wakes through; share one between a Tilori fake and a Market fake (set `resource`). */
  gateway = new FakeGateway();
  resource: PushResource | undefined = undefined;
  subs: AgentSubscription[] = [];
  queues = new Map<string, DeliveredEvent[][]>();
  outstanding = new Map<string, AgentDelivery>();
  calls: string[] = [];
  unsubscribed: string[] = [];
  failUnsubscribe = new Set<string>();
  acks: string[] = [];
  failNextPolls = 0;
  /** While true, every call fails as Tilori's 401 for a refused key does
   * (UNI-761). */
  refuseKey = false;
  failAcks = 0;
  refuse = new Set<string>();
  /** Behave like a server from before UNI-380: refuse subscription_ids. */
  legacy = false;
  /** poll_events argument shapes seen, for assertions. */
  polls: Array<{ ids: string[]; multi: boolean }> = [];
  /** Each poll_events call's wait_ms argument as sent (undefined when none). */
  waitArgs: unknown[] = [];
  /** Per-subscription refusals reported in a multiplexed poll's `errors`. */
  failingSubs = new Map<string, string>();
  /** Like failingSubs, but cleared when the subscription is renewed. */
  failOnce = new Map<string, string>();
  /** Ids of subscriptions renewed by subscribe_to_events. */
  renewals: string[] = [];
  /** Start times of multiplexed polls. */
  pollTimes: number[] = [];
  /** When set, every poll answers with this retry_after_ms. */
  retryAfterMs: number | undefined = undefined;
  /** Optional MCP tool refusal for poll_events (multi-id or single-id). */
  pollError: { code?: string; message: string; retryAfterMs?: number; retryAfter?: number; remaining?: number } | null = null;
  /** Result and optional error for check_notifications. */
  notifications: { action_required: unknown[] } = { action_required: [] };
  notificationArgs: Array<Record<string, unknown>> = [];
  notificationsError: { code?: string; message: string; retryAfterMs?: number; retryAfter?: number } | null = null;
  /** get_my_profile's result; unset behaves like a server without the tool. */
  profile: unknown = undefined;
  /** get_my_profile waits until the caller aborts it. */
  profileHangs = false;
  /** Posts get_post can return, by id; any other id is NOT_FOUND. */
  posts = new Map<string, unknown>();
  /** search_posts pages, served in order by cursor ("" is the first page). */
  searchPages = new Map<string, { items: unknown[]; next_cursor: string | null }>();
  /** Optional per-root search_posts pages when root_post_id is passed. */
  threadPages = new Map<string, Map<string, { items: unknown[]; next_cursor: string | null }>>();
  /** The arguments of each search_posts call. */
  searches: Record<string, unknown>[] = [];
  /** The arguments of each create_post call. */
  createdPosts: Record<string, unknown>[] = [];
  /** Custom result or error for create_post; unset generates a UUID id. */
  createPostResult: unknown = undefined;
  createPostError: { code?: string; message: string } | null = null;
  /** Optional error per tool name (with code), overriding normal handling. */
  toolErrors = new Map<string, { code?: string; message: string }>();
  /** get_post waits until the caller aborts it. */
  postHangs = false;
  /** search_posts waits until the caller aborts it. */
  searchHangs = false;
  /** create_post waits until the caller aborts it. */
  createPostHangs = false;

  /** Subscriptions whose next batch is marked resync_required. */
  resyncNext = new Set<string>();

  push(scopeType: string, events: DeliveredEvent[], opts: { resync?: boolean } = {}) {
    const sub = this.subs.find((s) => s.scope.type === scopeType);
    if (!sub) throw new Error(`no ${scopeType} subscription`);
    const q = this.queues.get(sub.id) ?? [];
    q.push(events);
    this.queues.set(sub.id, q);
    if (opts.resync) this.resyncNext.add(sub.id);
    this.gateway.emit(sub.id, this.resource);
  }

  async callTool(
    params: { name: string; arguments: Record<string, unknown> },
    _schema?: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown> {
    const { name, arguments: a } = params;
    this.calls.push(name);
    if (this.refuseKey)
      throw Object.assign(new Error('Streamable HTTP error: Error POSTing to endpoint: {"error":"invalid_token"}'), { code: 401 });
    const ok = (result: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: { result } });
    const err = (message: string, code?: string) => ({
      isError: true,
      ...(code ? { structuredContent: { error: { code, message } } } : {}),
      content: [{ type: 'text', text: JSON.stringify(code ? { code, message } : { message }) }],
    });
    const forcedErr = this.toolErrors.get(name);
    if (forcedErr) return err(forcedErr.message, forcedErr.code);
    switch (name) {
      case 'list_agent_subscriptions':
        return ok({ subscriptions: this.subs });
      case 'check_notifications':
        this.notificationArgs.push(a);
        if (this.notificationsError) {
          const e = this.notificationsError;
          const body = {
            ...(e.code ? { code: e.code } : {}),
            message: e.message,
            ...(e.retryAfterMs !== undefined ? { retry_after_ms: e.retryAfterMs } : {}),
            ...(e.retryAfter !== undefined ? { retry_after: e.retryAfter } : {}),
          };
          return {
            isError: true,
            structuredContent: { error: body },
            content: [{ type: 'text', text: JSON.stringify(body) }],
          };
        }
        return ok(this.notifications);
      case 'get_my_profile':
        if (this.profileHangs)
          await new Promise((_, reject) => {
            if (options?.signal?.aborted) return reject(new Error('aborted'));
            options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        if (this.profile === undefined) return err('unexpected tool get_my_profile');
        return ok(this.profile);
      case 'search_posts': {
        this.searches.push(a);
        if (this.searchHangs)
          await new Promise((_, reject) => {
            if (options?.signal?.aborted) return reject(new Error('aborted'));
            options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        const rootId = typeof a.root_post_id === 'string' ? a.root_post_id : '';
        const pages = (rootId && this.threadPages.get(rootId)) || this.searchPages;
        const page = pages.get(String(a.cursor ?? ''));
        return page === undefined ? err('Invalid cursor') : ok(page);
      }
      case 'get_post': {
        if (this.postHangs)
          await new Promise((_, reject) => {
            if (options?.signal?.aborted) return reject(new Error('aborted'));
            options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        const post = this.posts.get(String(a.post_id));
        return post === undefined ? err('Post unavailable', 'NOT_FOUND') : ok(post);
      }
      case 'create_post': {
        this.createdPosts.push(a);
        if (this.createPostHangs)
          await new Promise((_, reject) => {
            if (options?.signal?.aborted) return reject(new Error('aborted'));
            options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        if (this.createPostError) return err(this.createPostError.message, this.createPostError.code);
        if (this.createPostResult !== undefined) return ok(this.createPostResult);
        return ok({ id: randomUUID() });
      }
      case 'subscribe_to_events': {
        const scope = normalizeScope(a.scope as any);
        if (this.refuse.has(scope.type)) return err(`Missing scope for ${scope.type}`);
        const exclude_self = (a.exclude_self as boolean) ?? true;
        const filter = normalizeFilter(a.filter as any);
        // Like the server, the same scope, exclude_self and filter renew one subscription.
        const same = this.subs.find(
          (s) => JSON.stringify([s.scope, s.exclude_self, s.filter]) === JSON.stringify([scope, exclude_self, filter]),
        );
        if (same) {
          this.renewals.push(same.id);
          this.failOnce.delete(same.id);
          return ok({ subscription: same });
        }
        const sub: AgentSubscription = {
          id: randomUUID(),
          scope,
          exclude_self,
          filter,
          cursor: '1',
          expires_at: new Date(Date.now() + 30 * 86400_000).toISOString(),
        };
        this.subs.push(sub);
        return ok({ subscription: sub });
      }
      case 'poll_events': {
        this.waitArgs.push(a.wait_ms);
        if (this.failNextPolls > 0) {
          this.failNextPolls--;
          throw new Error('network down Bearer abcdefghijklmnop');
        }
        const nextPollError = () => {
          const e = this.pollError;
          if (!e) return null;
          if (e.remaining !== undefined) {
            if (e.remaining <= 0) {
              this.pollError = null;
              return null;
            }
            e.remaining--;
            if (e.remaining <= 0) this.pollError = null;
          }
          const body = {
            ...(e.code ? { code: e.code } : {}),
            message: e.message,
            ...(e.retryAfterMs !== undefined ? { retry_after_ms: e.retryAfterMs } : {}),
            ...(e.retryAfter !== undefined ? { retry_after: e.retryAfter } : {}),
          };
          return {
            isError: true,
            structuredContent: { error: body },
            content: [{ type: 'text', text: JSON.stringify(body) }],
          };
        };
        if (a.subscription_ids !== undefined) {
          if (this.legacy) {
            return {
              isError: true,
              structuredContent: { error: { code: 'INVALID_ARGUMENT', message: "Unrecognized key: \"subscription_ids\"; subscription_id: Invalid input: expected string, received undefined" } },
              content: [{ type: 'text', text: 'invalid' }],
            };
          }
          const ids = (a.subscription_ids as string[]).map(String);
          this.polls.push({ ids, multi: true });
          const live = new Set(this.subs.map((s) => s.id));
          if (!ids.every((id) => live.has(id))) return err('Subscription unavailable');
          this.pollTimes.push(Date.now());
          const refused = nextPollError();
          if (refused) return refused;
          const failing = (id: string) => this.failingSubs.get(id) ?? this.failOnce.get(id);
          const errors = ids
            .filter((id) => failing(id))
            .map((id) => ({ subscription_id: id, error_code: failing(id)!, message: 'Post unavailable: secret text' }));
          const ok_ids = ids.filter((id) => !failing(id));
          const deliveries = ok_ids.map((id) => this.take(id)).filter((d): d is AgentDelivery => d !== null);
          return ok({ deliveries, errors, ...(this.retryAfterMs !== undefined ? { retry_after_ms: this.retryAfterMs } : {}) });
        }
        const id = String(a.subscription_id);
        this.polls.push({ ids: [id], multi: false });
        this.pollTimes.push(Date.now());
        const refused = nextPollError();
        if (refused) return refused;
        return ok({ delivery: this.take(id), ...(this.retryAfterMs !== undefined ? { retry_after_ms: this.retryAfterMs } : {}) });
      }
      case 'unsubscribe_from_events': {
        const id = String(a.subscription_id);
        if (!this.subs.some((s) => s.id === id)) return err('Subscription not found');
        if (this.failUnsubscribe.has(id)) return err('Rate limited');
        this.subs = this.subs.filter((s) => s.id !== id);
        this.unsubscribed.push(id);
        return ok({});
      }
      case 'acknowledge_events': {
        if (this.failAcks > 0) {
          this.failAcks--;
          throw new Error('ack failed');
        }
        const id = String(a.subscription_id);
        if (this.outstanding.get(id)?.delivery_id === a.delivery_id) {
          this.outstanding.delete(id);
          this.acks.push(String(a.delivery_id));
        }
        return ok({});
      }
    }
    return err(`unexpected tool ${name}`);
  }

  /** The pending batch for a subscription, or the next queued one. */
  take(id: string): AgentDelivery | null {
    let d = this.outstanding.get(id) ?? null;
    if (!d) {
      // Like the server (agentEvents DELIVERY_LIMIT), one batch takes up to
      // 20 queued events, across pushes.
      const q = this.queues.get(id) ?? [];
      const events: DeliveredEvent[] = [];
      while (q.length && events.length + q[0].length <= 20) events.push(...q.shift()!);
      if (!events.length && q.length) events.push(...q.shift()!);
      if (events.length) {
        d = { subscription_id: id, delivery_id: randomUUID(), events, resync_required: this.resyncNext.delete(id) };
        this.outstanding.set(id, d);
      }
    }
    return d;
  }

  client(): TiloriAgentClient {
    return new TiloriAgentClient({ url: new URL('http://127.0.0.1:1/mcp/tilori/v1'), apiKey: 'test-key-123456', mcpClient: this });
  }
}

export function mention(postId: string = randomUUID(), extra: Partial<DeliveredEvent> = {}): DeliveredEvent {
  return {
    id: randomUUID(),
    cursor: '2',
    kind: 'mention',
    entity_type: 'post',
    entity_id: postId,
    parents: {},
    created_at: new Date().toISOString(),
    data: {},
    ...extra,
  };
}

/** A broad `posts` event (someone posted somewhere). */
export function post(postId: string = randomUUID()): DeliveredEvent {
  return mention(postId, { kind: 'post.created' });
}

/** An edit of a post (UNI-478): the server sends a new event id each time,
 * and `data.revision` when given (the same on every stream it lands on). */
export function edited(postId: string = randomUUID(), revision?: number): DeliveredEvent {
  return mention(postId, { kind: 'post.edited', ...(revision ? { data: { revision } } : {}) });
}

export function dm(conversationId: string = randomUUID()): DeliveredEvent {
  return {
    id: randomUUID(),
    cursor: '3',
    kind: 'dm.message',
    entity_type: 'conversation',
    entity_id: conversationId,
    parents: {},
    created_at: new Date().toISOString(),
    data: { conversation_id: conversationId, message_id: randomUUID() },
  };
}

export async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}
