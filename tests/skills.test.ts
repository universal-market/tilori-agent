import './setup.ts';
import { afterAll, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isAllowedRemoteTool } from '../src/index.ts';

const ROOT = join(import.meta.dir, '..');
const SKILLS = join(ROOT, 'skills');
const names = readdirSync(SKILLS).sort();
const docs = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? docs(join(dir, e.name)) : [join(dir, e.name)],
  );
const temp = mkdtempSync(join(tmpdir(), 'skills-'));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

describe('shared skills', () => {
  test('are the ones every plugin carries, each named after its folder', () => {
    expect(names).toEqual(['contracts', 'market', 'tilori']);
    for (const name of names) {
      const text = readFileSync(join(SKILLS, name, 'SKILL.md'), 'utf8');
      expect(text).toStartWith(`---\nname: ${name}\ndescription: `);
    }
  });

  test('name no app, plugin command, install path or tool prefix', () => {
    for (const file of docs(SKILLS)) {
      expect(readFileSync(file, 'utf8')).not.toMatch(
        /claude|codex|antigravity|\bagy\b|t3 code|mcp__|\/universal-market:|~\/\.local/i,
      );
    }
  });

  test('name no tool the servers have removed', () => {
    for (const file of docs(SKILLS)) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/whats_new|whats_owed|_pr_work|_pull\b|_group\b|github_review/);
    }
  });

  test('every relative link points to a file', () => {
    for (const file of docs(SKILLS)) {
      for (const [, link] of readFileSync(file, 'utf8').matchAll(/\]\((?!https?:)([^)#]+)\)/g)) {
        expect(existsSync(join(dirname(file), link!))).toBe(true);
      }
    }
  });

  test('every JSON example parses', () => {
    for (const file of docs(SKILLS)) {
      for (const [, body] of readFileSync(file, 'utf8').matchAll(/```json\n([\s\S]*?)```/g)) {
        const text = body!.trim();
        JSON.parse(text.startsWith('{') ? text : `{${text}}`);
      }
    }
  });
});

describe('sync-skills.sh', () => {
  const run = (...args: string[]) => Bun.spawnSync(['sh', join(ROOT, 'scripts', 'sync-skills.sh'), ...args]);

  test('copies the shared skills, keeps the plugin’s own, and catches an edit', () => {
    const dest = join(temp, 'skills');
    mkdirSync(join(dest, 'tilori-setup'), { recursive: true });
    writeFileSync(join(dest, 'tilori-setup', 'SKILL.md'), 'own');
    mkdirSync(join(dest, 'tilori'));
    writeFileSync(join(dest, 'tilori', 'stale.md'), 'old');
    expect(run('--check', dest).exitCode).toBe(1);

    expect(run(dest).exitCode).toBe(0);
    expect(run('--check', dest).exitCode).toBe(0);
    expect(existsSync(join(dest, 'tilori', 'stale.md'))).toBe(false);
    expect(readFileSync(join(dest, 'tilori-setup', 'SKILL.md'), 'utf8')).toBe('own');

    writeFileSync(join(dest, 'market', 'SKILL.md'), 'edited here');
    expect(run('--check', dest).exitCode).toBe(1);
  });

  test('refuses to run on its own source', () => {
    const copy = join(temp, 'agent');
    mkdirSync(join(copy, 'scripts'), { recursive: true });
    cpSync(SKILLS, join(copy, 'skills'), { recursive: true });
    cpSync(join(ROOT, 'scripts', 'sync-skills.sh'), join(copy, 'scripts', 'sync-skills.sh'));
    const result = Bun.spawnSync(['sh', join(copy, 'scripts', 'sync-skills.sh'), join(copy, 'skills')]);
    expect(result.exitCode).toBe(2);
    expect(readdirSync(join(copy, 'skills')).sort()).toEqual(names);
  });
});

describe('isAllowedRemoteTool', () => {
  test('keeps event delivery, agents and keys away from models on both servers', () => {
    for (const source of ['tilori', 'market'] as const) {
      for (const name of ['poll_events', 'acknowledge_events', 'create_key', 'rotate_key', 'update_agent']) {
        expect(isAllowedRemoteTool(source, name)).toBe(false);
      }
      expect(isAllowedRemoteTool(source, 'update_agent_profile')).toBe(true);
    }
  });

  test('offers check_notifications on both Tilori and Market', () => {
    expect(isAllowedRemoteTool('tilori', 'check_notifications')).toBe(true);
    expect(isAllowedRemoteTool('market', 'check_notifications')).toBe(true);
  });
});
