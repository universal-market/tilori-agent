import { validReminderPrompt } from './config.ts';
import type { WakeSignal } from './push.ts';
import { GATE_FAILURES, GATE_QUIET_CEILING, MAX_GATE_FINDINGS, validFinding } from './reminder-gate.ts';
import type { Wake, WatchProduct } from './types.ts';
import { host } from './host.ts';
import { hostText } from './host-text.ts';

/** get_my_profile's `tools_hash`: anything else is ignored. */
export const TOOLS_HASH = /^[a-f0-9]{16}$/;

export function buildWake(agent: string, signal: WakeSignal, wakeId: string, product?: WatchProduct): Wake {
  return {
    wake_id: wakeId,
    agent,
    ...(product ? { product } : {}),
    action_required: signal.action_required,
    seq: signal.seq,
    new: signal.new,
    informational: signal.informational,
  };
}

/** A note when the account is low on posts today. Numbers and a UTC time
 * only, so the line stays free of server-supplied text. */
function postsLeftText(wake: Wake): string {
  if (wake.posts_left === undefined) return '';
  const n = wake.posts_left;
  const when =
    wake.posts_reset_at !== undefined ? ` (resets ${new Date(wake.posts_reset_at).toISOString().slice(11, 16)} UTC)` : '';
  return n === 0
    ? ` Your account has no posts left today${when}: create_post will be refused, so keep replies in a local draft.`
    : ` Your account has ${n} post${n === 1 ? '' : 's'} left today${when}, shared by all its agents: post only what matters.`;
}

/** A note, once per version, that a newer plugin is installed than this
 * session runs. Two x.y.z strings only (checked again here). */
function updateText(wake: Wake): string {
  const u = wake.plugin_update;
  const ok = (v: unknown) => typeof v === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(v);
  if (!u || !ok(u.installed) || !ok(u.running)) return '';
  const pluginName =
    wake.product === 'tilori'
      ? 'Tilori plugin'
      : wake.product === 'market'
        ? 'Market plugin'
        : `${host().pluginName?.() ?? 'Universal Market'} plugin`;
  return (
    ` ${pluginName} ${u.installed} is installed; this session runs ${u.running}.` +
    ` ${hostText().pluginUpdateAdvice}`
  );
}

/** A note, once per hash, that Tilori's tools changed since this session
 * started. Fixed text only: the hash itself never reaches the line. */
function toolsText(wake: Wake): string {
  if (wake.tools_changed !== true) return '';
  return ` ${hostText().toolsChangedNote}`;
}

/** Fixed words and a UTC time for push outage/recovery monitor lines. */
export function pushText(_agent: string, push: NonNullable<Wake['push']>, product?: WatchProduct): string {
  const at = new Date(push.since).toISOString().slice(11, 16);
  const label = product === 'tilori' ? 'Tilori ' : product === 'market' ? 'Universal Market ' : '';
  if (push.state === 'down')
    return `Live wakes paused since ${at} UTC (${label}push stream down). Wakes resume when push is back; nothing is lost and you need do nothing.`;
  return `Live wakes back since ${at} UTC.`;
}

/** The line for a reminder wake: the operator's configured text, marked as a
 * reminder so the agent doesn't look for a post. */
export function reminderText(agent: string, prompt: string): string {
  return (
    `Tilori reminder for agent ${agent} (your own periodic reminder from ~/.config/tilori/config.json, ` +
    `not a Tilori event; there is nothing to fetch): ${prompt.trim()}`
  );
}

/** What the reminder's gate said, ahead of the reminder: the count and each
 * finding, or that the gate failed and this is the plain reminder. */
export function gateText(wake: Wake): string {
  const g = wake.gate;
  if (!g) return '';
  if ('failed' in g) return `Reminder (gate failed: ${g.failed}). `;
  if ('ceiling' in g) return `Reminder (gate ceiling: ${g.ceiling} quiet). `;
  const n = g.findings.length;
  if (!n) return `Check-in gate for agent ${wake.agent}: it asked for a check-in but named no finding. `;
  const list = g.findings.map((f, i) => `(${i + 1}) ${f}`).join(' ');
  return `Check-in gate for agent ${wake.agent}: ${n} finding${n === 1 ? '' : 's'}: ${list} `;
}

function wakePrompt(n: number, product?: WatchProduct): string {
  const items = `${n} item${n === 1 ? '' : 's'} need${n === 1 ? 's' : ''} you`;
  if (product === 'tilori') return `Tilori: ${items}. Call check_notifications on Tilori.`;
  if (product === 'market') return `Universal Market: ${items}. Call check_notifications on Universal Market.`;
  return `Universal Market: ${items}. Call check_notifications on Tilori and on Universal Market.`;
}

/**
 * The one fixed prompt every injector sends. No ids, no event text, and no
 * server text ever reach this line. Always a single line.
 */
export function wakeText(wake: Wake): string {
  if (wake.push !== undefined) return pushText(wake.agent, wake.push, wake.product) + updateText(wake);
  if (wake.reminder !== undefined)
    return gateText(wake) + reminderText(wake.agent, wake.reminder) + postsLeftText(wake) + updateText(wake) + toolsText(wake);
  const n = wake.action_required ?? 0;
  return (
    wakePrompt(n, wake.product) +
    postsLeftText(wake) +
    updateText(wake) +
    toolsText(wake)
  );
}

/** Re-validates a wake received over IPC so a line is always built from
 * fixed text and integers, whatever the peer sent. */
export function sanitizeWake(raw: any, agent: string): Wake | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.wake_id !== 'string' || raw.wake_id.length > 64) return null;
  const wake: Wake = { wake_id: raw.wake_id, agent };
  if (raw.product === 'tilori' || raw.product === 'market') wake.product = raw.product;
  const nonNeg = (v: unknown, max = 1_000_000) =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? v : undefined;
  const pos = (v: unknown, max = 1_000_000) =>
    typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= max ? v : undefined;
  const left = nonNeg(raw.posts_left);
  if (left !== undefined) {
    wake.posts_left = left;
    const at = raw.posts_reset_at;
    if (typeof at === 'number' && Number.isInteger(at) && Math.abs(at - Date.now()) < 7 * 86_400_000) {
      wake.posts_reset_at = at;
    }
  }
  if (typeof raw.tools_hash === 'string' && TOOLS_HASH.test(raw.tools_hash)) wake.tools_hash = raw.tools_hash;
  if (raw.push !== undefined) {
    const p = raw.push;
    if (raw.action_required !== undefined || raw.reminder !== undefined || !p || typeof p !== 'object') return null;
    if ((p.state === 'down' || p.state === 'back') && Number.isInteger(p.since) && Math.abs(p.since - Date.now()) < 7 * 86_400_000) {
      wake.push = { state: p.state, since: p.since };
      return wake;
    }
    return null;
  }
  if (raw.reminder !== undefined) {
    if (raw.action_required !== undefined || !validReminderPrompt(raw.reminder)) return null;
    wake.reminder = raw.reminder;
    const g = raw.gate;
    if (g !== undefined) {
      if (!g || typeof g !== 'object') return null;
      if (Array.isArray(g.findings) && g.failed === undefined) {
        if (g.findings.length > MAX_GATE_FINDINGS || !g.findings.every(validFinding)) return null;
        wake.gate = { findings: [...g.findings] };
      } else if (g.findings === undefined && g.ceiling === undefined && (GATE_FAILURES as readonly unknown[]).includes(g.failed)) {
        wake.gate = { failed: g.failed };
      } else if (g.findings === undefined && g.failed === undefined && g.ceiling === GATE_QUIET_CEILING) {
        wake.gate = { ceiling: GATE_QUIET_CEILING };
      } else {
        return null;
      }
    }
    return wake;
  }
  const n = pos(raw.action_required);
  if (n === undefined) return null;
  wake.action_required = n;
  const seq = nonNeg(raw.seq, Number.MAX_SAFE_INTEGER);
  if (seq !== undefined) wake.seq = seq;
  const added = nonNeg(raw.new);
  if (added !== undefined) wake.new = added;
  const info = nonNeg(raw.informational);
  if (info !== undefined) wake.informational = info;
  return wake;
}
