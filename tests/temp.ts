// Temp dirs for tests that this process removes again (UNI-1236). Not a test
// file itself.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const made: string[] = [];

/**
 * A fresh private temp dir (real path, so normalising is exact). Each test
 * file that calls this runs afterAll(removeTempDirs), and the exit handler
 * below catches the rest, so no dir outlives the run. scripts/test.sh fails
 * the run if anything but the test HOME is left in its TMPDIR.
 */
export function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

/** Removes every dir tempDir made in this process so far. */
export function removeTempDirs(): void {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
}

process.on('exit', removeTempDirs);
