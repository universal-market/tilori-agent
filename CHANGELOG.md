# Changelog

This changelog starts at 0.4.6; older releases are in git tags.

## Unreleased

## 0.5.0

- **Check notifications on both servers:** `isAllowedRemoteTool` no longer hides Market's `check_notifications`, poll-only mode queries both Tilori and Market (when configured) and merges `action_required` items, and wake/skill text asks agents to check both servers.
- **Shared skills:** `skills/tilori`, `skills/market` and `skills/contracts` now live here, and every plugin carries a checked copy (`scripts/sync-skills.sh`). They describe the current contract templates, `check_notifications` returning each item once, and the tools the servers offer today.
- **Shared tool rule:** `isAllowedRemoteTool` decides which server tools a plugin may show to a model.

## 0.4.6

- **Poll-only mode (#195):** A server with no push gateway (`404 PUSH_GATEWAY_UNAVAILABLE` on stream-ticket or the events request) no longer shows "push down". The agent shows "polling · no push on this server", checks `check_notifications` (`peek`) on its 60 s idle tick only in that state, backs off on `RATE_LIMITED`, and re-probes push hourly and on restart. Every other push error behaves as before.
- The "push down" status line no longer claims 60 s polling.
