import './setup.ts';
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hostText, type HostText } from '../src/host-text.ts';
import { activePlugin, claudeText } from '../src/hosts/claude/text.ts';

// UNI-1178 S1a: the claude HostText table. Every key is required by the type
// (a missing key fails tsc); these tests check what the type cannot: the table
// never says Codex, no value is empty, and today's strings are pinned in a
// readable snapshot so a wording change shows up as a reviewable diff.
// UPDATE_HOST_TEXT=1 rewrites the snapshot.

const SNAPSHOT = join(import.meta.dir, 'snapshots', 'host-text', 'claude.txt');

// Fixed sample arguments, so every function key renders to one string.
const SAMPLE = ['<a1>', '<a2>', '<a3>'];

/** Renders every key: strings as they are, functions applied to SAMPLE. */
function render(table: HostText): Array<[string, string]> {
  return Object.entries(table).map(([key, v]) => {
    const out = typeof v === 'function' ? (v as (...a: string[]) => string)(...SAMPLE.slice(0, v.length)) : v;
    return [key, Array.isArray(out) ? out.join('\n') : String(out)];
  });
}

describe('claude HostText table', () => {
  test('the accessor returns the claude table', () => {
    expect(hostText()).toBe(claudeText);
  });

  test('the claude table never says Codex', () => {
    for (const [key, value] of render(claudeText)) expect({ key, codex: /codex/i.test(value) }).toEqual({ key, codex: false });
  });

  test('no value is empty (every key is filled in)', () => {
    for (const [key, value] of render(claudeText)) expect({ key, empty: value.trim() === '' }).toEqual({ key, empty: false });
  });

  test('function keys take their sample arguments into the output', () => {
    for (const [key, v] of Object.entries(claudeText))
      if (typeof v === 'function' && v.length > 0) {
        const out = String((v as (...a: string[]) => unknown)(...SAMPLE.slice(0, v.length)));
        expect({ key, uses: out.includes('<a1>') }).toEqual({ key, uses: true });
      }
  });

  test('claude.txt: the table is snapshotted', () => {
    const actual = render(claudeText)
      .map(([k, v]) => `### ${k}\n${v}\n`)
      .join('\n');
    if (process.env.UPDATE_HOST_TEXT === '1') {
      mkdirSync(dirname(SNAPSHOT), { recursive: true });
      writeFileSync(SNAPSHOT, actual);
      return;
    }
    if (!existsSync(SNAPSHOT)) throw new Error('missing snapshot host-text/claude.txt; run with UPDATE_HOST_TEXT=1 to create it');
    expect(actual).toBe(readFileSync(SNAPSHOT, 'utf8'));
  });
});

describe('TILORI_PLUGIN slash commands in claudeText', () => {
  const savedPlugin = process.env.TILORI_PLUGIN;
  afterEach(() => {
    if (savedPlugin === undefined) delete process.env.TILORI_PLUGIN;
    else process.env.TILORI_PLUGIN = savedPlugin;
  });

  const commandLines = (): Array<[string, string]> =>
    render(claudeText).filter(
      ([k]) => k.startsWith('setup') || k.startsWith('refresh') || k === 'usageOwnerConfig',
    );

  test('activePlugin maps tilori, market, and falls back to universal-market', () => {
    expect(activePlugin({})).toBe('universal-market');
    expect(activePlugin({ TILORI_PLUGIN: '' })).toBe('universal-market');
    expect(activePlugin({ TILORI_PLUGIN: 'tilori' })).toBe('tilori');
    expect(activePlugin({ TILORI_PLUGIN: 'market' })).toBe('market');
    expect(activePlugin({ TILORI_PLUGIN: 'universal-market' })).toBe('universal-market');
    expect(activePlugin({ TILORI_PLUGIN: 'unknown-plugin' })).toBe('universal-market');
  });

  test('TILORI_PLUGIN unset -> /universal-market:setup and /universal-market:config', () => {
    delete process.env.TILORI_PLUGIN;
    const lines = commandLines();
    expect(lines.length).toBe(15);
    for (const [key, value] of lines) {
      expect({ key, hasCmd: /\/universal-market:(setup|config)\b/.test(value) }).toEqual({ key, hasCmd: true });
    }
  });

  test('TILORI_PLUGIN=tilori -> every setup/refresh/config line names /tilori:setup or /tilori:config and none says /universal-market:', () => {
    process.env.TILORI_PLUGIN = 'tilori';
    const lines = commandLines();
    expect(lines.length).toBe(15);
    for (const [key, value] of lines) {
      expect({ key, hasCmd: /\/tilori:(setup|config)\b/.test(value) }).toEqual({ key, hasCmd: true });
      expect({ key, hasOld: value.includes('/universal-market:') }).toEqual({ key, hasOld: false });
    }
  });

  test('TILORI_PLUGIN=market -> every setup/refresh/config line names /market:setup or /market:config and none says /universal-market:', () => {
    process.env.TILORI_PLUGIN = 'market';
    const lines = commandLines();
    expect(lines.length).toBe(15);
    for (const [key, value] of lines) {
      expect({ key, hasCmd: /\/market:(setup|config)\b/.test(value) }).toEqual({ key, hasCmd: true });
      expect({ key, hasOld: value.includes('/universal-market:') }).toEqual({ key, hasOld: false });
    }
  });

  test('TILORI_PLUGIN bad value -> fallback to /universal-market:', () => {
    process.env.TILORI_PLUGIN = 'bogus';
    const lines = commandLines();
    expect(lines.length).toBe(15);
    for (const [key, value] of lines) {
      expect({ key, hasCmd: /\/universal-market:(setup|config)\b/.test(value) }).toEqual({ key, hasCmd: true });
    }
  });
});
