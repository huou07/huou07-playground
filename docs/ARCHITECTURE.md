# Target architecture

## Current and chosen direction

The legacy reference is Python stdlib HTTPServer plus static HTML/CSS/JS.
The Rust workspace now serves static assets and the dashboard route groups
(health, owner session, control, setup, filesystem, telemetry) on loopback; the
preserved Python reference remains for parity checks and as the source of
behaviour to compare against. See [IMPLEMENTATION.md](IMPLEMENTATION.md)
for source coverage and [ROADMAP.md](ROADMAP.md) for dated CI evidence.
The boundaries below are component responsibilities, not implemented isolation.
Preserve static assets and migrate behavior in slices with parity fixtures.
Existing third-party apps remain external integrations, not rewritten services.

Use Rust with Tokio, Axum, Tower/tower-http, Serde and tracing as the initial
backend components. The initial server uses Axum/Tokio/tower-http with a checked-in
Cargo.lock; Serde/tracing and a policy store are still candidates. Review the locked
features/licences before adding dependencies; do not regenerate the graph implicitly.
Use SQLite for redacted audit history, sessions and file job metadata; choose one maintained Rust binding then. Files remain ordinary filesystem
objects. Never put NAS bytes or credentials in a database/cache. Do not introduce
PostgreSQL, microservices or a queue without a measured requirement.

## Process boundaries

| Component | Identity and responsibility |
| --- | --- |
| Static UI / dashboard API | Owner account; telemetry and owner-authenticated API orchestration on loopback |
| Control helper | Same owner account; peer-checked Unix socket, PAM authentication, relay/VPN-app/login dispatch, and a refusal for every other operation |
| NAS / host file adapter | Owner account; descriptor-relative NAS and Storage access, private tickets |

These are components, not privilege boundaries: in single-user mode everything runs
as `huou07`, so a harness can read anything the owner can read. That is the owner's
deliberate 2026-10-15 choice; do not describe the host as worker-isolated.
Authenticate owner sessions using an established maintained implementation (PAM via
`crates/server/src/helper.rs`). A VPN/loopback listener and an Origin header are not
owner authentication. Keep owner-only API state and session material out of
telemetry endpoints. Authorize every request; deny before metadata or preview reads.
Helper IPC checks kernel peer credentials and a narrow authenticated protocol; never
accept command strings, arbitrary systemd unit text or shell fragments from a request.

Owner API binaries, session DB, unit configuration, helper and all writable ancestor
paths must stay outside anything a harness can rewrite, so a harness cannot replace
the installed executable. Prefer authentication plus namespace/socket exposure
controls over assuming the peer is friendly.

## Rust workspace evolution

- crates/policy: pure typed rules, operation mapping, conflict decisions, revision.
- crates/platform-linux: capability probes and enforcement compiler/adapters.
- crates/server: existing health/static crate; grow API, owner sessions, telemetry
  and file job orchestration only as callers need them.
- crates/helper: narrow privileged IPC, only if integration proves it necessary.
- web/static: preserved UI; split readable modules by feature as each is touched.
- tests/fixtures and tests/integration: synthetic data and OS boundary scenarios.

Avoid empty crates and speculative traits. Add a boundary when the first real
caller needs it. Use typed errors for denied, unavailable and unsupported;
API errors must not reveal a sensitive filename or value to unauthorized callers.

## Applications

Every registered application is a stored link: a name, a URL and an optional
description, opened in a new tab. The server does not supervise, wrap or isolate
what an application does once it runs. DeepSeek Harness is one such application
with one extra affordance: it publishes a one-time login URL that the browser
cannot derive, so `/api/apps/launch` (`crates/server/src/telemetry.rs`) hands that
URL to an authenticated owner through `deploy/dsh-dashboard-launcher.py`. That
handoff is a convenience for DSH over VPN, not an isolation boundary.

Relays (`crates/server/src/relays.rs`, `native_proxy.rs`) bind `10.8.0.1` + `wg0` and
forward to loopback listeners with no authentication of their own: a relayed port is
a service that must defend itself. Keep that property when adding a relay.

## Storage capacity semantics

The host browser samples the selected mount with statvfs-equivalent values:
total = blocks × fragment size, free = bfree × fragment size,
available = bavail × fragment size, used = total − free. Return byte counts plus
mount/sample identity; display explicit decimal GB or binary GiB. Available is
subject to filesystem reservation, quotas and the service identity; do not imply
it guarantees an upload will succeed or equals owner quota headroom. Record the
identity/capability limitation when an adapter cannot observe owner availability.
Do not substitute raw block-device capacity for mounted filesystem usage.

## Caching, latency and energy

First use bounded in-process TTL/single-flight caches for non-sensitive telemetry
and app health, with timestamps and stale/error states. Collect on demand or with
low-frequency shared collectors; request count must not multiply sampling work.
Use streaming transfers, pagination and bounded blocking work off the async executor.
UI polling is scoped to visible views, stops when hidden, avoids overlap and
backs off on failures. Preserve configurable refresh intervals. Route changes,
sign-ins and visibility events fire in the same turn, so their scheduling work is
coalesced per turn rather than starting one identical request per event.

CPU and network rates come from two counter readings, not from one. A request
that finds no recent sample must not answer `null` for a rate the owner can see
on screen, so the collector measures a short (~120 ms) window and returns a real
number on the first paint; after that the cached sample is subtracted and no
sleep is paid. Icons follow the same rule at the other end: the app registry is
rebuilt on every poll, so the browser keeps one blob per app name and reuses it
instead of refetching every logo every 15 seconds.

Static shell responses serve the owner's own 4G bill, so: precache the app shell
in a service worker and never cache owner data; answer every navigation from the
cache; revalidate the rest with `Cache-Control: no-cache` plus an ETag so a
reload is a body-less `304`; compress with Brotli; and keep route-level code out
of the boot payload (`xterm.js`, 488 KB, loads only on the Terminal route). A new
build must invalidate the old shell automatically — cache names are versioned and
a background byte comparison of `/` triggers one reload. This project has no
bundler, so the manifest and worker are hand-written and stay dependency-free.

Redis is optional. Do not reuse another application's Redis or assume its presence
makes it safe. Add it only if multiple processes need shared non-sensitive cached
data and CI comparison shows lower p95 latency or resource use after including
Redis memory, CPU, wakeups and writes. Keep a working no-Redis path, bounded TTL,
private connectivity and explicit license/version choice. Policy decisions and
revocations always consult authoritative current state; no stale allow cache.

No CPU governor, swap, GPU, filesystem or power-management host changes are part
of optimization. Measure product idle/open/transfer cost before changing architecture.
CPU package energy is not whole-machine electricity; CI cannot establish target-host
watts. Hardware energy acceptance awaits owner-authorized measurement.

## Migration and rollback

Port health/static routes and safe read APIs first, then sessions, NAS/Storage and
remaining parity. Preserve old behavior fixtures;
security-sensitive routes may intentionally change only with a documented contract.
Keep the Python reference executable in CI until replacement parity passes.
No dual production listener or automated switch on the owner's host.
Use schema versions, atomic migrations with backup/restore and stable .deb data paths.
Only delete legacy source once its replacement has evidence and rollback is recorded.
