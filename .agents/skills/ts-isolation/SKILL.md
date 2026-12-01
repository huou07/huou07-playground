---
name: ts-isolation
description: Implement or review Turtle Shell owner authentication, secret detection, harness launching and the honest same-UID limits of single-user mode. Excludes ordinary telemetry and styling.
---

# Turtle Shell security boundary

Read [security](../../../docs/SECURITY.md) and
[architecture](../../../docs/ARCHITECTURE.md) for the scoped boundary.

Turtle Shell runs in **single-user** mode: the dashboard, the control helper and every
harness run as the owner (`huou07`). There are no worker accounts, no ACL policy,
no broker approvals and no Landlock ruleset. Work that assumes those mechanisms
is obsolete — say so instead of implementing against them.

## Procedure

1. Name the principal and the operation/object at risk. In single-user mode the
   only principal is the owner, so the questions are: can an unauthenticated
   caller reach this route, and can a harness mislead the owner?
2. Check the four real gates before anything else: PAM owner login
   (`helper.rs` `authenticate()`), the session+CSRF+Origin gate in `api.rs`
   `gate()`/`origin_ok()`, the helper peer check (`helper.rs` `client()`), and
   descriptor-relative path resolution with `O_NOFOLLOW` (`files.rs`).
3. Keep detection honest. `guard.rs` and `scan.rs` detect and redact; they do not
   prevent a same-UID read. Never write copy that implies otherwise, and never
   report a same-UID copy as prevented.
4. Preserve secrets handling: never print, log, serialize or test with real secret
   values; use synthetic fixtures only. Owner-only responses must stay owner-only.
5. When reviewing a relay or VPN app, remember relays add no authentication
   (`relays.rs`, `vpn_apps.rs`): the relayed service must defend itself. Check
   rate limits, TLS and app-level auth on the app, not on the relay.
6. Report confirmed behavior, unverified assumptions and unsupported guarantees
   separately. A passing unit test of detection logic cannot establish isolation.

## Completion and output

The selected owner journey works, unauthenticated access fails, and the documented
limits match the code. Report enforcement, CI evidence, uncovered bypasses and
owner acceptance separately. Do not test against the live owner host unless the
owner has authorized that lane in [validation](../../../docs/VALIDATION.md).
