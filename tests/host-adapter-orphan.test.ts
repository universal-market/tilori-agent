import './setup.ts';
import { describe, expect, test } from 'bun:test';
import { orphanCheckStarted, runWakes, stopOrphanCheck } from '../src/watch.ts';

describe('host adapter orphan check', () => {
  test('runWakes with exitWithParent true starts the orphan check without keeping the process alive', async () => {
    stopOrphanCheck();
    expect(orphanCheckStarted()).toBe(false);

    const ac = new AbortController();
    ac.abort();

    await runWakes({
      agent: 'wren',
      config: { agents: { wren: {} } },
      injector: {
        kind: 'custom-host',
        deliver: async () => 'accepted',
      },
      signal: ac.signal,
      exitWithParent: true,
    });

    try {
      expect(orphanCheckStarted()).toBe(true);
    } finally {
      stopOrphanCheck();
    }
  });
});
