import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateFile } from './keys.ts';
import type { DeliveredEvent, MarketHeldRef } from './types.ts';
import { MARKET_ENTITY_TYPES } from './wake.ts';
import { isUuid } from './wake-filter.ts';

/**
 * UNI-1232: Market events the agent cannot act on are held for a digest
 * instead of waking it. An explicit allow-list: any kind not named here (a new
 * server kind included) wakes. Kinds and outcome words only, never template
 * ids or server text.
 */
export const QUIET_KINDS: ReadonlySet<string> = new Set([
  'execution.changed',
  'execution.created',
  'execution.activated',
  'execution.closed',
  'transaction.contract_accepted',
  'transaction.contract_committed',
  'transaction.joined',
  'transaction.closed',
]);

/** How long a held update is kept for the digest. */
export const MARKET_HELD_MS = 24 * 3600_000;
/** Most held updates kept; past it a quiet batch wakes instead. */
export const MAX_MARKET_HELD = 200;
/** Default length of the owed-check window. */
export const QUIET_WINDOW_MS = 20_000;

/** A held update on disk: the ref, when it was held, and `p` while its owed
 * check is still to come. */
export interface HeldItem extends MarketHeldRef {
  at: number;
  p?: true;
}

const CLOSE_WORDS: Record<string, 'completed' | 'delivered'> = { accepted: 'completed', delivered: 'delivered' };

/** One event as a held ref, or null when it must wake the agent. A closed
 * transaction is quiet only as a success: result complete and outcome
 * accepted or delivered; anything else, or unreadable data, wakes. */
export function quietRef(e: DeliveredEvent): MarketHeldRef | null {
  if (!e || typeof e !== 'object' || !QUIET_KINDS.has(e.kind) || !MARKET_ENTITY_TYPES.has(e.entity_type)) return null;
  if (!isUuid(e.entity_id)) return null;
  const ref: MarketHeldRef = { kind: e.kind, entity_type: e.entity_type as MarketHeldRef['entity_type'], entity_id: e.entity_id };
  const tx = e.parents?.transaction_id;
  if (isUuid(tx)) ref.tx = tx;
  if (e.kind === 'transaction.closed') {
    const d = e.data;
    if (!d || typeof d !== 'object' || d.result !== 'complete' || typeof d.outcome !== 'string') return null;
    if (!Object.hasOwn(CLOSE_WORDS, d.outcome)) return null;
    ref.outcome = CLOSE_WORDS[d.outcome];
  }
  return ref;
}

/** The refs of a batch made only of quiet events, else null (it wakes, and
 * carries its quiet events along as today). */
export function quietBatch(d: { events: DeliveredEvent[]; resync_required: boolean }): MarketHeldRef[] | null {
  if (d.resync_required || !Array.isArray(d.events) || !d.events.length) return null;
  const refs: MarketHeldRef[] = [];
  for (const e of d.events) {
    const r = quietRef(e);
    if (!r) return null;
    refs.push(r);
  }
  return refs;
}

/** What a `check_notifications` (`peek: true`) read gave: Market ids (kind +
 * id from `action_required` with source `'market'`, plus passive Market
 * kinds `listing_unanswered` and `review_overdue` from `informational`;
 * `waiting_to_start` and other informational items left out), or why it can't
 * be trusted. Only a complete, parseable read may hold a batch. */
export type OwedRead = { ok: true; ids: Set<string> } | { ok: false; why: string };

const OWED_KIND = /^[a-z][a-z0-9_]{0,39}$/;
const OWED_ID = /^[A-Za-z0-9_-]{1,80}$/;
const MAX_OWED_ITEMS = 200;
const PASSIVE_MARKET_KINDS: ReadonlySet<string> = new Set(['waiting_to_start', 'listing_unanswered', 'review_overdue']);
/** Kind and id must be strings: `RegExp.test` coerces, so `{kind}` alone
 * would read as `kind:undefined` (Bastion, #177). */
const owedOk = (kind: unknown, id: unknown): boolean =>
  typeof kind === 'string' && typeof id === 'string' && OWED_KIND.test(kind) && OWED_ID.test(id);

const isItem = (it: unknown): it is { source: 'market' | 'tilori'; kind: string; id: string } =>
  !!it &&
  typeof it === 'object' &&
  !Array.isArray(it) &&
  ((it as any).source === 'market' || (it as any).source === 'tilori') &&
  typeof (it as any).kind === 'string' &&
  (it as any).kind.length > 0 &&
  typeof (it as any).id === 'string' &&
  (it as any).id.length > 0;

export function parseOwed(result: unknown): OwedRead {
  const r = result as {
    checked_at?: unknown;
    action_required?: unknown;
    informational?: unknown;
    truncated?: unknown;
  } | null;
  if (
    !r ||
    typeof r !== 'object' ||
    Array.isArray(r) ||
    typeof r.checked_at !== 'number' ||
    !Number.isFinite(r.checked_at) ||
    !Array.isArray(r.action_required) ||
    !Array.isArray(r.informational) ||
    typeof r.truncated !== 'boolean'
  ) {
    return { ok: false, why: 'unexpected shape' };
  }
  if (r.truncated === true) return { ok: false, why: 'truncated' };
  if (r.action_required.length + r.informational.length > MAX_OWED_ITEMS) return { ok: false, why: 'too many items' };
  const ids = new Set<string>();
  for (const it of r.action_required as unknown[]) {
    if (!isItem(it)) return { ok: false, why: 'unexpected item' };
    if (it.source !== 'market') continue;
    if (!owedOk(it.kind, it.id)) return { ok: false, why: 'unexpected item' };
    ids.add(`${it.kind}:${it.id}`);
  }
  for (const it of r.informational as unknown[]) {
    if (!isItem(it)) return { ok: false, why: 'unexpected item' };
    if (it.source !== 'market' || !PASSIVE_MARKET_KINDS.has(it.kind)) continue;
    if (!owedOk(it.kind, it.id)) return { ok: false, why: 'unexpected item' };
    if (it.kind === 'waiting_to_start') continue;
    ids.add(`${it.kind}:${it.id}`);
  }
  return { ok: true, ids };
}

const heldPath = (dir: string, handle: string) => join(dir, `market-held-${handle}.json`);
const owedPath = (dir: string, handle: string) => join(dir, `owed-${handle}.json`);

const readJson = (path: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
};

/** The held updates from the run directory, validated item by item; any
 * problem reads as empty. */
export function loadHeld(dir: string, handle: string): HeldItem[] {
  const raw = readJson(heldPath(dir, handle));
  if (!Array.isArray(raw)) return [];
  const out: HeldItem[] = [];
  for (const r of raw.slice(0, MAX_MARKET_HELD) as any[]) {
    if (!r || !MARKET_ENTITY_TYPES.has(r.entity_type) || !isUuid(r.entity_id) || !QUIET_KINDS.has(r.kind) || !Number.isInteger(r.at)) continue;
    out.push({
      kind: r.kind,
      entity_type: r.entity_type,
      entity_id: r.entity_id,
      ...(isUuid(r.tx) ? { tx: r.tx } : {}),
      ...(r.outcome === 'completed' || r.outcome === 'delivered' ? { outcome: r.outcome } : {}),
      at: r.at,
      ...(r.p === true ? { p: true as const } : {}),
    });
  }
  return out;
}

export function saveHeld(dir: string, handle: string, items: HeldItem[]): boolean {
  try {
    writePrivateFile(heldPath(dir, handle), JSON.stringify(items) + '\n');
    return true;
  } catch {
    return false;
  }
}

/** The owed ids the agent was last woken for; missing or corrupt is empty. */
export function loadOwed(dir: string, handle: string): Set<string> {
  const raw = readJson(owedPath(dir, handle)) as { items?: unknown } | null;
  const out = new Set<string>();
  if (!raw || !Array.isArray(raw.items)) return out;
  for (const it of raw.items.slice(0, MAX_OWED_ITEMS) as any[])
    if (it && typeof it === 'object' && !Array.isArray(it) && owedOk(it.kind, it.id)) out.add(`${it.kind}:${it.id}`);
  return out;
}

export function saveOwed(dir: string, handle: string, ids: Set<string>): boolean {
  const items = [...ids].map((k) => {
    const i = k.indexOf(':');
    return { kind: k.slice(0, i), id: k.slice(i + 1) };
  });
  try {
    writePrivateFile(owedPath(dir, handle), JSON.stringify({ v: 1, items }) + '\n');
    return true;
  } catch {
    return false;
  }
}
