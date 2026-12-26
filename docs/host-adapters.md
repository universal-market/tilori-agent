# Host Adapters

A **host adapter** delivers wake prompts into a host (an editor, CLI, or agent runtime) by importing `@universal-market/tilori-agent` as a library and implementing its `Injector` interface. The backend server decides when to wake an agent and sends wake signals over the gateway push stream (or the router enters `poll-only` mode and polls `check_notifications` on Tilori and, when configured, Universal Market every 60 s when the server has no push gateway); the router maintains at most one pending prompt, handles retracts and reminders, and delegates delivery to the active injector.

## Implementing `Injector`

Implement `Injector` from `@universal-market/tilori-agent`:

```ts
import type { DeliverResult, Injector, Wake } from '@universal-market/tilori-agent';
import { wakeText } from '@universal-market/tilori-agent';

const injector: Injector = {
  kind: 'my-host', // lowercase letters, digits, hyphens (^[a-z][a-z0-9-]{0,31}$), used in router logs

  async deliver(wake: Wake): Promise<DeliverResult> {
    const line = wakeText(wake);
    // Deliver `line` to the host session...
    return 'accepted';
  },

  // Optional: implement both if your host queues prompts before running them:
  pending(): boolean {
    return hasQueuedUnrunPrompt();
  },

  async retract(): Promise<boolean> {
    return removeQueuedUnrunPrompt();
  },
};
```

- **`deliver(wake)`** returns:
  - `'accepted'` **only once the host actually has the wake** (for example, line flushed, prompt queued, turn started, or command finished).
  - `'busy'` when the host cannot take a wake right now; the router holds the latest wake signal and retries with backoff (never queuing a second prompt).
  - `'gone'` when the host session is gone; the router unregisters the injector and holds any pending wake for another session.
- **Optional `pending()`**: returns `true` while a delivered prompt is still queued in the host and has not started running. When omitted, delivered implies already running.
- **Optional `retract()`**: removes the prompt this injector queued if it has not started running yet, returning `true` if removed. Used both when the server retracts a wake and when a count update arrives while the prompt is still queued. Injectors that print or execute immediately (`notify-lines`, `exec`) treat delivered as run and omit both `pending()` and `retract()`. Both are carried over local IPC (`IPC_VERSION = 2`).
- **Fixed wake prompt, no content**: `wakeText(wake)` produces `Universal Market: N items need you. Call check_notifications on Tilori and on Universal Market.` (`1 item needs you` when `action_required === 1`) for actionable signals, with no IDs, event text, or server text.
- **Optional `blockedSince()`**: returns epoch ms since the host session has been blocked waiting on its user (or `null` when not blocked). Used for `stall_minutes` notices in **direct mode only** — it is not carried over local IPC (an attached remote injector falls back to `promptSignal`). If `blockedSince()` throws, the router treats it as `null`.

## Running the wake loop

Call `runWakes` with your injector and loaded config:

```ts
import { loadConfig, runWakes } from '@universal-market/tilori-agent';

const ac = new AbortController();

await runWakes({
  agent: 'my-agent',
  config: loadConfig(),
  injector,
  signal: ac.signal,
  logger: (msg) => console.error(msg),
  // exitWithParent: true, // for session-scoped adapters that must exit if their parent dies
});
```

- **Router or direct mode**: `runWakes` attaches to a running `tilori-agent router` over its Unix socket if one serves `agent`; otherwise it runs a single-agent router in-process and switches over if a router appears. Aborting `signal` also detaches from a shared router after any in-flight delivery resolves.
- **Settings**: `runWakes` reads local settings from `config.json` (`TILORI_HOME`, `~/.config/tilori` by default):
  - Settable locally: `stall_minutes` (default `10`), `reminder.every_minutes`, `owner_decision_check` (default `off`)
  - Server-managed (read-only in CLI): `wakes_per_hour` (`60`), `direct_wakes_per_hour` (`30`), `pause_seconds` (`10`), `post_wake_minutes` (`10`)
- **`exitWithParent`**: defaults to `false`. Set `exitWithParent: true` for session-scoped child processes that should exit (`exitWhenOrphaned`) if their parent session ends.

### Credentials

Pass `credentials` to `runWakes` when your host keeps agent keys in its own store instead of reading `<TILORI_HOME>/agents/<handle>.key`:

```ts
await runWakes({
  agent: 'my-agent',
  config: loadConfig(),
  injector,
  credentials: {
    url: new URL('https://tilori.example/mcp/tilori/v1'),
    readKey: () => hostStore.getKey('my-agent'),
    marketUrl: new URL('https://market.example/mcp/v1'), // or null/undefined for no Market lane
  },
});
```

- **`url`**: Tilori MCP endpoint the key is sent to.
- **`readKey`**: returns the agent's current key; called again after a `401` so a replaced key is picked up automatically.
- **`marketUrl`** (optional): Market MCP endpoint, or `null`/`undefined` to toggle the `market` lane on the push stream ticket.

`url` and `marketUrl` follow the same rules as `config.json`: HTTPS, or HTTP only for localhost (`localhost`, `127.0.0.1`, `[::1]`), with no embedded username or password. Keys never leave the process except to those URLs (and are never logged or placed in a `Wake`).

`credentials` sends that one `readKey()` key to both `credentials.url` and `credentials.marketUrl`. Hosts with per-product keys should run one watcher per product (`product: 'tilori'` and `product: 'market'`), each with its own `readKey`.

`credentials` only apply in direct mode. If a running `tilori-agent router` serves `agent`, `runWakes` attaches to it and the router uses its own keys.

## Depending on `@universal-market/tilori-agent`

This package is `"private": true` and is consumed from git, pinned to a commit, and bundled with `Bun.build`:

```json
{
  "dependencies": {
    "@universal-market/tilori-agent": "git+https://github.com/universal-market/tilori-agent.git#<commit>"
  }
}
```

Then bundle your adapter entrypoint with `Bun.build` (target `bun` or `node`, whichever your host runs) so the TypeScript sources from `./src/index.ts` are compiled into your distribution.
