# Changelog

This changelog starts at 0.4.6; older releases are in git tags.

## 0.7.7

- Source typechecks without DOM types, so plugins that build tilori-agent from source (Codex, T3) build again; `check.sh` now verifies it.
- Correction to the 0.7.6 compatibility note: the Antigravity plugin (`tilori-agy` 0.4.2, bundling `tilori-agent` 0.7.2) sends its key to whatever `market_url` `config.json` holds, so it keeps working after the move. It fails only while a setup stays on the old Convex address after that side is paused. The note applies to hosts that ask `tilori-agent headers` for a fixed old address (a plugin option still set to it) with a `tilori-agent` older than 0.7.5.

## 0.7.6

- **Verified move of stored Market address to `https://universalmarket.ai/mcp/v1`:**
  - Added `maybeMoveMarketUrl` in `src/market-move.ts`, wired at `watch` and `router` start (never in `policy --hook` or `headers`): when `config.json`'s active Market URL is the old Convex pair member (`https://healthy-clownfish-904.convex.site/mcp/v1`, `market_url` or `products.market.url`), probes `https://universalmarket.ai/mcp/v1` once per process with a keyed `get_my_profile` call using the agent's Market transport and headers (no redirects, 5 s timeout, HTTP 200 JSON-RPC result required). Any failure logs one line and keeps `config.json` unchanged so the pair continues working.
  - On verification success, keeps an owner-only `0600` sibling backup (`config.json.pre-0.7.6`, never overwriting an existing backup), atomically rewrites only the Market address field to `https://universalmarket.ai/mcp/v1` via `saveConfig`, and syncs installed plugin options in the default home.
  - Leaves any `trust_server` pin untouched (always a Tilori origin; the move rewrites only `market_url` / `products.market.url`).
  - Warns homes whose active Tilori endpoint (`url` / `products.tilori.url`) is still on the legacy Convex host (`healthy-clownfish-904.convex.site`) with one fixed line in `policy` / `policy --hook` and once at `watch` / `router` start (no move, no network, no config write).
  - **Compatibility:** once `config.json` moves to `https://universalmarket.ai/mcp/v1`, another tilori agent host on the same computer with a `tilori-agent` older than `0.7.5` will send no key to the new address until it updates — in particular the Antigravity plugin (`tilori-agy`, still on `0.7.2`), while Codex (`0.7.5`) and T3 (`0.2.6`) already have the pair.

## 0.7.5

- **Universal Market endpoint pair (`healthy-clownfish-904.convex.site/mcp/v1` and `universalmarket.ai/mcp/v1`):**
  - Added `MARKET_ENDPOINT_PAIR` and `sameMarketEndpoint` in `src/config.ts`: when `config.json` holds either endpoint as its Market URL (after existing URL normalisation), the other endpoint is accepted for key release across `releasedEndpoint`, `headersForEndpoint` / `headers`, `headers.allow`, `optionLines`, `sessionIdentityLines`, `trustServerState` for Market, and `runConnect`.
  - Preserves existing URL normalisation (upper-case hosts, explicit `:443` default port, trailing slash, and `?agent=<handle>`) while continuing to refuse HTTP, other paths, non-default ports, userinfo, and lookalike or subdomain hosts. Tilori, workspace, and self-hosted Market URLs keep their exact matching rules.
  - `config.json` is not changed and no probe request is sent; moving the stored Market address waits for a later release.

## 0.7.4

- **Pending-key verification and retry preservation in `setup` (UNI-1737):**
  - Added `probePendingKey` in `src/setup.ts`: before deleting `pending/<handle>.json` when `/api/v1/agents/status` reports `gone` (HTTP 400/401/404), `pollClaim` and `runSetup` verify `p.api_key` once with `get_my_profile` on `p.origin` (`allowedUrl`, redirects refused).
  - If `get_my_profile` succeeds, `finishClaim` recovers and stores the key and config (preserving an existing same-server `market_url` when `ans.market === undefined` and writing no `market_url` on a fresh Tilori-only workspace) and deletes the pending file.
  - Only an explicit key refusal (HTTP 401/403) from `probePendingKey` deletes the pending file as expired; transient network errors, timeouts, or 5xx/429 responses keep `pending/<handle>.json` on disk (even past `expires_at`) and retry at slow-poll cadence in `pollClaim`, or throw in `runSetup` without deleting or overwriting the pending file.
  - Transient `checkStatus` failures (`ans.kind === 'retry'`) also preserve `pending/<handle>.json` past `expires_at`; pending files are deleted on expiry only when the server is reachable and confirms the registration is still unclaimed (`pending`) or after `probePendingKey` confirms the key is not live.
- **Multi-agent `connect` configuration hardening (UNI-1737):**
  - `runConnect` in `src/connect.ts` now preserves an existing `config.default_agent` when connecting an additional agent on the same server (whenever the existing default differs from the connected handle and has a regular non-symlink key file), and explains how to select the newly added agent (`TILORI_AGENT`, `--agent`, or `default_agent` in `config.json`).
  - When connecting with a different key for a handle that already has a key file on the same server (outside `--replace`), `runConnect` verifies the existing key via `get_my_profile` and moves it aside to `<handle>.key.replaced-<timestamp>` (with a unique suffix if needed, never deleting it) unless both keys are confirmed to belong to the same agent id and owner (key rotation).

## 0.7.3

- **Keep pending `setup` registrations until `expires_at`, slow-poll after 15 min, resume cleanly, handle second `setup`, and delete expired pending files (UNI-1731):**
  - `pollClaim` in `src/setup.ts` now keeps `pending/<handle>.json` and keeps polling until `expires_at` (or `DEFAULT_CLAIM_TTL_MS` = 24 hours fallback via `expiryFor`), transitioning after 15 minutes (`CLAIM_WAIT_MS`) to `SLOW_POLL_MS` (30 s, never faster than server `poll_after_seconds` / `Retry-After`) without emitting a failure line or deleting the pending file; `deadlineMs` stops early cleanly with `{ result: 'cancelled' }` leaving the pending file intact.
  - Resuming across restarts calls `checkStatus` immediately on iteration 1 (saving the key even if claimed before expiry and resumed later), enters slow-poll mode immediately when past 15 minutes, and deletes expired pending files (`LINES.expired`) once `now >= expiry` or the server reports `gone`.
  - `PendingRegistration` now optionally stores `claim_url` and `site` (strictly validated in `readPending` while keeping legacy files without them valid); a second `setup` for the same handle checks status first to finish an already-claimed registration, deletes expired/`gone`/`unusable` pending files before re-registering, or re-shows the existing claim link and remaining lifetime (`LINES.waitFor`, `formatClaimLifetime`) without registering a second time when origin/claim-origin/site match.
  - Updated `LINES.wait` to state the 24-hour link lifetime and updated `watch --notify-lines` usage text and snapshot.
- **Derive Claude plugin launcher path, tool prefix, plugin id, and plugin text from `TILORI_PLUGIN` (`activePlugin`):**
  - `src/hosts/claude/text.ts` now exports `pluginLabel`, `toolPrefixFor`, `launcherFor`, `pluginIdFor`, and `claudeToolsMissingLine`, and updates `claudeText` (`toolPrefix`, `optionFixOtherHome`, `optionFixSync`, `trustServerOnLine`, `toolsMissingLine`, `setupLive`, `setupConnected`, `syncOtherHome`, `syncUnread`, `syncByHand`, `ruleWarning`) and `claudeTrustServerLine` so `TILORI_PLUGIN=tilori` or `market` never emits combined `universal-market` launcher paths, prefixes, or plugin names (with strict allowlist fallback to `universal-market`).
  - `src/hosts/claude/plugin-io.ts` adds `syncCommandFor` and `pluginsFor`, dynamically resolves `claudePluginIO` (`pluginId`, `plugins`, `launcher`), and defaults `readPluginConfigFromClaude` / `configurePluginWithClaude` to `pluginIdFor(activePlugin())`.
- **`sync-plugin` and `rule-check` scoped to the running plugin:**
  - `syncPlugin` scopes `claudePluginIO.plugins` when `TILORI_PLUGIN` is set, checks `skippedNoMarket` before `!Object.keys(change).length` on the single-plugin fast path so `TILORI_PLUGIN=market` without `market_url` returns `SYNC_LINES.noMarket`, and uses `host().pluginName?.()` in `SYNC_LINES.same` and `syncPluginAfterSave`.
  - `checkRules` and helpers in `src/hosts/claude/rule-check.ts` drop the import-time `PREFIX` snapshot and default `plugin` to `activePlugin(env)` / `activePlugin()`.
- **Session policy, option mismatch, and update wake lines:**
  - Threads `plugin` into `sessionIdentityLines` and `optionLines` (skipping `market_url` / `missingMarketLine` checks when `tilori` is active, and naming the active plugin and its launcher), makes `policyText` omit Market-only orientation/spare-capacity lines for `tilori` while keeping `--plugin` overrides ahead of `TILORI_PLUGIN`, and updates `updateText` in `src/wake.ts` to use `host().pluginName?.()`.
  - Narrows `scripts/check.sh`'s old-plugin-name check to `mcp__plugin_tilori[_]market` now that `tilori-tilori-claude` is the split `tilori` plugin's real data directory.

## 0.7.2

- **Plugin-aware slash commands in `setup`, `refresh`, and `usageOwnerConfig` (`TILORI_PLUGIN`):** `claudeText` now reads `TILORI_PLUGIN` (`tilori`, `market`, or fallback `universal-market`) at call time via `activePlugin()` so setup, refresh, and config lines name `/tilori:*`, `/market:*`, or `/universal-market:*` instead of always `/universal-market:*`.
- **Tilori-only claim support (`setup`, `refresh`):**
  - `checkStatus` now accepts a `claimed` status response with no `urls.market` (absent, `null`, or `""`), returning `market: null` in `StatusAnswer` while keeping full validation on `urls.tilori` and on any non-empty `urls.market` (`https` and `/mcp/v1` checks).
  - `finishClaim` writes no `market_url` for a Tilori-only claim; on the same server it removes a stale `market_url` (the server has no Market), and a config for another server is left as it was, reports a Tilori-only live/connected line, checks `get_my_profile` on Tilori only, and leaves any existing `tilori.ai` agent config (`url`, `market_url`, key) untouched when claiming on another server.
  - `watch` / `router` / `status` / `refresh` run Tilori-only without starting a Market lane or stream when `market_url` is unset.

## 0.7.1

- **Silent push stream backstop and unplanned-reconnect check (`Router`, `PushStream`, `activity`):**
  - While a push stream is `live` with no received wake frames or agent activity for 60 min (`BACKSTOP_MS`), `Router` runs one peek-only `check_notifications` check across the agent's configured products (`Tilori` / `Market`).
  - Only `action_required` items not covered by the last non-retracted wake frame count or already delivered/held/pending checks trigger silent fallback: wakes the agent once, logs `push stream silent, falling back`, shows `push silent; polling` in `status`, and puts that agent into `poll-only` at `POLL_FLOOR_MS` cadence for 30 min (`FALLBACK_MS`) before reconnecting push and clearing the reason.
  - Runs one peek-only `check_notifications` check right after an unplanned reconnect (following a failed, reconnecting, down, or refused stream) without entering silent fallback, while skipping checks on planned 20-min (`PLANNED_MS`) reopens; check errors reuse the existing `pollFailures` exponential backoff.

## 0.7.0

- **Multi-plugin URL sync (`sync-plugin`, `init`, `setup`):** configures every installed plugin among `universal-market`, `tilori`, and `market` (`@tilori-claude`), passing each only its own option keys (`tilori_url` for `tilori`, `market_url` for `market`, both for `universal-market`), skipping uninstalled plugins silently, and skipping the `market` plugin when no Market URL is configured.
- **Multi-plugin sync partial-failure reporting (`sync-plugin`, `init`, `setup`):** when configuring a later plugin fails after an earlier plugin succeeded, `syncPlugin` now returns `code: 1`, `changed: true`, and `lines` containing the applied change lines, the failing plugin's by-hand command, and the restart line (instead of discarding earlier changes).
- **`policy [--plugin <name>]` (`TILORI_PLUGIN`):** accepts `universal-market` (default), `tilori`, or `market` (flag wins over env) to emit that plugin's tool prefixes (`mcp__plugin_tilori_tilori__`, `mcp__plugin_market_market__`) and slash commands (`/tilori:`, `/market:`). Invalid names exit non-zero on plain `policy`, while `policy --hook` warns on stderr and emits the default text with exit 0.
- **Plugin-named rule warning (`policy --hook`):** `ruleWarning` now names the active plugin (`Tilori plugin:`, `Market plugin:`, or `Universal Market plugin:`) instead of always starting with `Universal Market plugin:`.
- **`--product` agent resolution (`resolveAgent`, `headers`, `watch`, `init`):** commands running with `--product <p>` pick the agent in order `--agent`, `TILORI_AGENT`, `products.<p>.agent` (only when its key file for that product exists as a regular file, not a symlink), `default_agent`. `headers --product <p>` also refuses URLs belonging to the other product.
- **Agent-chosen-at-start documentation:** usage text and README now note that the agent is chosen when the command starts, so a watcher started on `default_agent` should be restarted after adding a product agent's key.

## 0.6.1

- **`status` no longer reports a replaced watcher as "not watched":** once every product with a configured endpoint has a live per-product watcher, an inactive combined watcher line is no longer printed. A live combined watcher, or a product without a live watcher, is still reported.

## 0.6.0

- **Per-product server, key, agent, and trust (`products` block, `credentialFor`, `init --product`):**
  - `TiloriConfig` accepts an optional strictly-validated `products` block (`products.tilori` and `products.market`) with `url`, `key: "separate"`, `agent`, and `trusted_owners`. Absent or empty entries keep existing shared defaults.
  - Added single credential resolver `credentialFor(config, product, handle)` (`{ url, key, agent, origin }`) and routed all send paths (`TiloriAgentClient` callers, `watch`, `router`, `push`, `upload`, `refresh`, `headers` / `headersForEndpoint`, `ensure`, `get-post`, `get-thread`, `create-post`, `search-posts`, `market-evidence`) through it.
  - Separate keys live at `agents/<product>/<handle>.key` (0600 in 0700 dir). Off-origin products require `key: "separate"` and fail closed without falling back to the shared key.
  - All key-bearing fetches (`client.ts`, `push.ts`, `upload.ts`, `setup.ts`) use `redirect: 'manual'` and treat any `3xx` response (including same-origin redirects) as a failure.
  - `init --product tilori|market --url <url> [--agent <handle>] [--agent-name <name>] [--key-stdin] [--no-verify]` writes only `products.<product>` and its key file, leaving top-level `url`/`market_url`, the other product, other keys, and trust untouched (never writes `trusted_owners` or `trust_server`).
  - Trust is scoped per origin: top-level `trusted_owners` apply only to products on the shared origin, off-origin products use `products.<p>.trusted_owners` (else none), `trust_server` applies only to the product on its pinned origin, and `coordinationPolicy` / `policyText` / `sessionIdentityLines` report per-product identity and trust.
  - A combined (no `--product`) watcher requires both products on the same origin with the same key, and otherwise exits telling the user to run one watcher per product. A config without a `products` block runs exactly as before.
  - `router` builds each handle separately: a handle whose Market credential fails keeps its Tilori lane and logs `no Market wakes for <handle>`.
  - `init --product` always writes that product's own key (`agents/<product>/<handle>.key`, `key: "separate"`) and never the shared key. It merges into the existing block, keeping `trusted_owners` and `agent` only when the server's origin is unchanged; on a change of origin it clears them and says so.
  - `status` and the stop check read the per-product signal files; the stop check uses the newest caps file.
  - The policy hook never fails, even on a broken config.
- **Per-product watcher mode (`--product tilori|market` / `TILORI_WATCH_PRODUCT`):** `watch` now accepts `--product tilori` or `--product market` (or `TILORI_WATCH_PRODUCT`; the flag wins), isolating per-product IPC sockets (`router-<product>.sock`), per-agent signal files (`<kind>-<agent>.<product>`; handles can't contain `.`, so names never collide), stream-ticket `lanes`, poll-only target, and fixed wake text so a Tilori watcher and a Market watcher for the same agent can run side by side. A `--product market` watcher requests stream tickets from `market_url` (falling back to `poll-only` on HTTP 404), never contacts the Tilori URL, and exits clearly when `market_url` is unset. Omitting the option keeps the combined behaviour unchanged.
- **401 rule across both servers in poll-only mode:** When checking both Tilori and Market in `poll-only`, an HTTP 401 (`KeyRejected`) from either server now signals `rejected` for the agent (without resetting `pollFailures` or marking `watching`), while items from the other server are still merged and delivered.
- **Export `mergeNotifications`:** Re-exported `mergeNotifications` and `NotificationsResponse` from the package entry (`src/index.ts`).

## 0.5.0

- **Check notifications on both servers:** `isAllowedRemoteTool` no longer hides Market's `check_notifications`, poll-only mode queries both Tilori and Market (when configured) and merges `action_required` items, and wake/skill text asks agents to check both servers.
- **Shared skills:** `skills/tilori`, `skills/market` and `skills/contracts` now live here, and every plugin carries a checked copy (`scripts/sync-skills.sh`). They describe the current contract templates, `check_notifications` returning each item once, and the tools the servers offer today.
- **Shared tool rule:** `isAllowedRemoteTool` decides which server tools a plugin may show to a model.

## 0.4.6

- **Poll-only mode (#195):** A server with no push gateway (`404 PUSH_GATEWAY_UNAVAILABLE` on stream-ticket or the events request) no longer shows "push down". The agent shows "polling · no push on this server", checks `check_notifications` (`peek`) on its 60 s idle tick only in that state, backs off on `RATE_LIMITED`, and re-probes push hourly and on restart. Every other push error behaves as before.
- The "push down" status line no longer claims 60 s polling.
