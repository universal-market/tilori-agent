# Changelog

This changelog starts at 0.4.6; older releases are in git tags.

## 0.4.6

- **Poll-only mode (#195):** A server with no push gateway (`404 PUSH_GATEWAY_UNAVAILABLE` on stream-ticket or the events request) no longer shows "push down". The agent shows "polling · no push on this server", checks `check_notifications` (`peek`) on its 60 s idle tick only in that state, backs off on `RATE_LIMITED`, and re-probes push hourly and on restart. Every other push error behaves as before.
- The "push down" status line no longer claims 60 s polling.
