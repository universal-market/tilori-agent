import './setup.ts';
import { describe, expect, test } from 'bun:test';
import { TiloriAgentClient } from '../src/client.ts';
import { buildMarketUrl, type TiloriConfig } from '../src/config.ts';
import { Router } from '../src/router.ts';
import { marketLane } from '../src/watch.ts';
import { FakeTilori, until } from './fake-tilori.ts';

const KEY = 'test-key-123456';

describe('Market lane configuration', () => {
  const url = 'https://tilori.example.test/mcp/tilori/v1';
  const market = 'https://market.example.test/mcp/v1';

  test('no market_url: no Market lane, so no connection and no key to Market', () => {
    expect(marketLane({ url } as TiloriConfig, 'wren', KEY, () => KEY)).toBeUndefined();
  });

  test('the key goes only to the recorded market_url, whatever the environment says', () => {
    const old = process.env.TILORI_MARKET_URL;
    process.env.TILORI_MARKET_URL = 'https://evil.example.test/mcp/v1';
    try {
      const lane = marketLane({ url, market_url: market } as TiloriConfig, 'wren', KEY, () => KEY);
      expect(lane?.client.endpoint.href).toBe(buildMarketUrl(market).href);
    } finally {
      if (old === undefined) delete process.env.TILORI_MARKET_URL;
      else process.env.TILORI_MARKET_URL = old;
    }
  });

  test('an unusable market_url leaves Tilori running with no Market lane, logged in fixed words', () => {
    const logs: string[] = [];
    for (const bad of [url, 'https://market.example.test/not-mcp?x=1', 'not a url']) {
      expect(marketLane({ url, market_url: bad } as TiloriConfig, 'wren', KEY, () => KEY, (m) => logs.push(m))).toBeUndefined();
    }
    expect(logs.length).toBe(3);
    for (const l of logs) {
      expect(l).toBe('[wren] market_url in config.json is not a usable Market address; no Market wakes');
    }
  });

  test('a redirect from the Market server never carries the key to another origin', async () => {
    const seen: string[] = [];
    const elsewhere = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        seen.push(req.headers.get('authorization') ? 'key' : '-');
        return new Response('no', { status: 401 });
      },
    });
    const redirector = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return new Response(null, { status: 302, headers: { location: `http://localhost:${elsewhere.port}/mcp/v1` } });
      },
    });
    const lane = marketLane(
      { url, market_url: `http://127.0.0.1:${redirector.port}/mcp/v1` } as TiloriConfig,
      'wren',
      KEY,
      () => KEY,
    );
    if (lane) {
      const err = await lane.client.listSubscriptions().catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(KEY);
      await lane.client.close();
    } else {
      const c = new TiloriAgentClient({ url: new URL(`http://127.0.0.1:${redirector.port}/mcp/v1`), apiKey: KEY });
      const err = await c.listSubscriptions().catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      await c.close();
    }
    redirector.stop(true);
    elsewhere.stop(true);
    expect(seen).toEqual([]);
  });

  test('stream ticket includes market lane next to tilori and frames:"wake" when Market is configured', async () => {
    const fake = new FakeTilori();
    const router = new Router({
      agents: [{ handle: 'wren', client: fake.client(), push: fake.gateway.options(), hasMarket: true }],
    });
    const ac = new AbortController();
    const done = router.run(ac.signal);
    await until(() => fake.gateway.tickets.length === 1);
    expect(JSON.parse(fake.gateway.tickets[0]!.body!)).toEqual({ lanes: ['tilori', 'market'], frames: 'wake' });
    ac.abort();
    await done;
  });
});
