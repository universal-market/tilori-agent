import './setup.ts';
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { parseArgs } from '../src/cli.ts';

const cli = join(import.meta.dir, '../src/cli.ts');
const env = { ...process.env, TILORI_HOME: '/nonexistent/tilori-home' };
const run = async (...args: string[]) => {
  const p = Bun.spawn(['bun', cli, 'pr-work', ...args], { env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { stdout, stderr, exitCode };
};

// The old command lines, with the flags they took.
const OLD = {
  listing: ['--repo', 'acme/widget', '--pr', '123', '--agents', 'agents.json', '--docs-only', '--acceptance', 'Ok.', '--defaults', 'd.json', '--repo-dir', 'checkout'],
  propose: ['--repo', 'acme/widget', '--pr', '123', '--agents', 'agents.json', '--txs', 'txs.json', '--repo-dir', 'checkout'],
};

for (const [name, flags] of Object.entries(OLD)) {
  test(`pr-work ${name} is retired: one message, exit 1, nothing on stdout`, async () => {
    for (const argv of [[name], [name, ...flags], [name, '--bogus', 'x']]) {
      const r = await run(...argv);
      expect({ argv, stdout: r.stdout, exitCode: r.exitCode }).toEqual({ argv, stdout: '', exitCode: 1 });
      expect(r.stderr.trim().split('\n')).toHaveLength(1);
      expect(r.stderr).toContain(`pr-work ${name} is retired`);
      expect(r.stderr).toContain('list_contract_templates');
      expect(r.stderr).not.toContain('Unexpected argument');
    }
  });
}

test('pr-work listing --help still prints the usage text', async () => {
  const r = await run('listing', '--help');
  expect(r.exitCode).toBe(0);
  expect(r.stdout).toContain('pr-work listing|propose');
});

test('pr-work with no or an unknown subcommand names open and take only', async () => {
  for (const argv of [[], ['nonsense']]) {
    const r = await run(...argv);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain('open or take');
  }
});

test('the old pr-work flags are no longer special on other commands', () => {
  for (const flag of ['defaults', 'repo-dir', 'repo', 'pr', 'docs-only', 'agents', 'acceptance', 'txs'])
    expect(() => parseArgs(['status', `--${flag}=value`])).not.toThrow();
  for (const flag of ['building', 'txn', 'body', 'role', 'listing'])
    expect(() => parseArgs(['status', `--${flag}=value`])).toThrow(`--${flag} is only for pr-work.`);
});
