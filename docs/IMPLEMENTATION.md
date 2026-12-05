# Current implementation map

Source identity: `codex/h07p-product` at the merge of `origin/codex/h07p-product`
(`9b89914a`). The tables below describe what the source on this branch implements;
[ROADMAP.md](ROADMAP.md) owns task state and executed evidence, and dated runtime
claims live in [docs/evidence/](evidence/).

The 2026-10-15 inspection baseline that described Permissions, Auto Detect, private
NAS and Storage as absent was written against branch `codex/p1-rust-health-static`
at `67dbcda7` and contradicted the implemented product. It is removed rather than
kept as a second, contradictory "current" map; its dated observations remain in
[AUDIT-2026-10-15.md](AUDIT-2026-10-15.md) and
[evidence/product-native-20261015.md](evidence/product-native-20261015.md).

| Boundary | Current source | Implemented behavior |
| --- | --- | --- |
| Linux entry points | [main](../crates/server/src/main.rs) | HTTP dashboard, control helper and owner file actor |
| Owner API | [API](../crates/server/src/api.rs) | PAM login, private SQLite sessions, memory-only proof for reads/mutations, CSRF and identity-bound download/media tickets |
| Native dashboard | [telemetry](../crates/server/src/telemetry.rs) | Metrics (CPU, memory, storage, GPU, power and `/sys/class/hwmon` fan tachometers with `fan*_max`-derived percentages), processes, services, Cockpit, VPN, apps/icons, launch, registry mutation and per-app systemd control; bounded work and caches. `command()` forwards only `XDG_RUNTIME_DIR`/`DBUS_SESSION_BUS_ADDRESS` so `systemctl --user` can answer at all; a unit is identified from the registry's `service` field, then the app name, then the port its URL uses (unit-file `--port`/`PORT=`/`:PORT` literals and `ExecStart` launcher scripts, then `/proc` socket inodes), always matched against a server-read unit list. That list is read from the manager's own unit directories plus its generator output rather than from `systemctl list-unit-files` (2 ms instead of 260 ms, and the two agreed name for name); port claims are read from the unit files directly instead of spawning `systemctl cat` per unit (65 ms instead of 2.4 s over 279 units); and per-app states are one batched `systemctl show` per scope instead of two spawns per app |
| Firewall status | [telemetry](../crates/server/src/telemetry.rs), [legacy](../web/app.py) | Read-only `ufw status verbose` parse (status, logging, default policies, rules); an unreadable firewall returns `available: false`, never "inactive" |
| Control helper | [helper](../crates/server/src/helper.rs) | Peer-checked owner control socket, PAM authentication, relay/VPN-app/login dispatch; anything else is refused |
| Integrated files | [files](../crates/server/src/files.rs) | Private NAS and owner Storage, descriptor-relative operations, previews/ranges, streamed uploads, explicit recovery and atomic replacement; bounded filename-only search. Traversal uses `O_PATH` on every intermediate component, so a `--x` root (this host's `/`) can be walked through; `fs_places` lists only directories the account can actually read, because a root that must not be listed is a normal hardened state, not an error |
| App setup | [VPN apps](../crates/server/src/vpn_apps.rs), [logins](../crates/server/src/app_logins.rs) | Host-listener discovery, reviewed wg0-only relays, selected existing-login export/merge and supported public web password changes |
| Private web access | [relays](../crates/server/src/relays.rs), [native bridge](../crates/server/src/native_proxy.rs) | VPN-only relays, existing native web auth substitution and LAN handoff, HTTP/chunked/SSE/WebSocket transport |
| Owner UI | [product UI](../web/static/product.js) | Private NAS as an icon grid and Storage as a full file manager (readable-place chips, details column, open/new file/new folder/rename/cut/copy/paste/delete/upload/download, keyboard accelerators), the application registry with per-app start/stop/restart, and the owner sign-in dialogs; works on VPN HTTP without secure-context randomUUID |
| Owner terminal | [terminal](../crates/server/src/terminal.rs), [terminal UI](../web/static/terminal.js) | Single-use ticket, WebSocket PTY bridge over one bounded master/slave pair, `xterm.js` front end with mobile key strip; login shell as the owner, capped sessions and 30-minute idle close. The page connects on navigation (no "Open terminal" step), waits for a session that stays live rather than the page-load snapshot (`sessionReady` single-flight plus the `window.tsSession()` getter), and guards re-entry so one route event mints one ticket. `mirrorSheet()` adopts xterm's runtime stylesheet through `document.adoptedStyleSheets` because `style-src 'self'` blocks its inline `<style>` — without it the cursor, blink, ANSI colours and selection background never apply. Long-press/tap selection lives in `cellFromPoint`/`wordAt`/`setSelection` (viewport→buffer rows via `buffer.active.viewportY`) and drives the floating `.selection-bar`; the PTY sets `IUTF8` in `c_iflag` (`set_utf8_input`) so line editing erases characters rather than bytes, and scrolling is owned by `terminal.js` (`glideTo`/`restScroll`/`paintShift`; the sub-row offset is measured against `buffer.viewportY`, the row actually painted, and `term.onRender` re-issues the row change until the viewport catches up — anchoring it to `floor(position)` instead painted a one-frame reversal that read as judder; the view rests on a fraction rather than snapping, because the snap moved content after the gesture had stopped; capture-phase wheel, `touch-action: none` drag with momentum) instead of xterm's one-row-per-event handler |
| NAS over LAN | [lan](../crates/server/src/lan.rs) | Opt-in second listener on the private IPv4 at `LAN_PORT = 8766`: TCP forward to the loopback server (so the same cookie/CSRF/origin gate applies), one `ufw` rule scoped to the /24, preference in `$TS_STATE_DIR/lan.json` reconciled at boot, `GET/POST /api/nas/lan`, URL published beside the Files badge. Switching off is a hard guarantee that does not depend on that moment's routing: `stop()` sets the flag, joins the accept thread (the listener binding is a local, so its drop is what releases the port), and shuts down every forwarded socket held in the connection registry before returning, then `close_firewall()` reads `ufw status numbered`, deletes every `8766/tcp … ALLOW` rule — whatever subnet it was written for — and re-reads to confirm none survived. `BOUND` is only true while the socket exists, so the switch and `status()` cannot claim a share the kernel does not have. Switching on waits up to 5 s for the bind and fails closed: an unbindable address undoes the preference rather than promising a port. Boot with `enabled:false` runs the same `stop()` + `close_firewall()` sweep instead of trusting the flag |
| App shell and offline | [service worker](../web/static/sw.js), [manifest](../web/static/manifest.webmanifest), [registration](../web/static/pwa.js) | `manifest.webmanifest` (standalone, icons 192/512/maskable/180, Home–Files–Terminal shortcuts) plus a hand-written worker, because this project has no bundler and `vite-plugin-pwa`/`next-pwa` do not apply. The worker precaches the shell (`/`, three CSS files, `app.js`, `navigation.js`, `product.js`, `pwa.js`, favicon, manifest, icons) so a reload transfers no body, answers every navigation from that cache, and serves any other same-origin GET cache-first while filling the cache on a miss. `/api/**` is never cached or intercepted: a stale metric or file listing would be a lie, and every answer belongs to a signed-in session. A deploy needs no manual step — the worker re-fetches `/` in the background at most every 5 minutes, compares bytes, refetches the shell when the HTML changed and asks open pages to reload once; `activate` deletes every cache whose name is not the current `ts-shell-v3`. That version is bumped by hand whenever a shell file changes without the HTML changing, because the background check only notices a deploy through `/`: without a bump a phone keeps running the old script against new HTML. Registration asks `updateViaCache: 'none'`. The terminal assets are deliberately NOT precached: xterm.js is 488 KB raw and the route loads it on demand, after which the cache-first path keeps it |
| Static responses | [server router](../crates/server/src/api.rs) | Static files carry `Cache-Control: no-cache` plus the strong ETag `ServeDir` already computes, so a reload is a conditional request that answers `304` with no body while a deploy still shows up on the first request. `/api/**` and any response that already set its own header stay `no-store`. Bodies are Brotli or gzip (`CompressionLayer`, `CompressionLevel::Precise(9)`, `DefaultPredicate` minus `application/octet-stream`/`application/zip` so owner downloads are never re-encoded) — measured shell: 187185 B raw → 48491 B Brotli. The reference `web/app.py` offers the same `no-cache` + ETag + gzip contract from the standard library |
| File surfaces | [product UI](../web/static/product.js) | One component, two presentations, chosen by a segmented Icons/List switch that persists in `localStorage`: the tile grid is the default for both Files and Storage, the table is opt-in for column work and owns the details column. Both share one bounded `div.file-scroll` sized by `fitScroller()` from the viewport, so a large folder scrolls in place and the page chrome stays reachable |
| Maintenance | [lifecycle](../deploy/package/lifecycle.py), [setup](../deploy/package/setup.py) | Versioned .deb, snapshots, rollback, dependency planning, install/update/repair/data-retaining uninstall and public listener migration |

Permissions, Auto Detect and Credential Guard no longer have source: `guard.rs`,
`scan.rs`, `sandbox.rs`, `sensitive.rs`, `redact.rs` and `web/static/guard.js` were
deleted on 2026-12-01, along with the `/api/control/*` and `/api/security/*`
routes. A reference to any of them is stale.

Python `web/app.py` remains the preserved reference for the legacy dashboard and is
not the security model: its same-origin mutation check is not independent owner
authentication, and new private/control APIs must not inherit it.

Native journeys are in `tests/native/`; kernel/cgroup/package lifecycle fixtures
are `tests/package-*.sh`; browser contracts are `tests/e2e/`. Runtime evidence and
limits remain separate: native model/provider login is intentionally untested,
own-store same-UID isolation is unresolved by design, arbitrary hardware parity
and complete energy/performance targets are not established.

## Inspect only the surface needed

For metrics work, start with `web/app.py:linux_metrics` and its helper functions,
the corresponding Python tests, `web/static/app.js:paint`, and the Rust server.
Supply synthetic proc/sys data, clock/counter samples and command results to both
implementations. Production fixture injection must never be a public path parameter.
Compare absent/malformed/denied data, first and later samples, reset counters,
null values, units and rounding. Use tolerances only for declared nondeterministic
fields. Test a real Rust HTTP response and render it in the preserved UI; intercepted
browser responses alone cannot prove that path.

[ROADMAP.md](ROADMAP.md) owns remaining work and source/run evidence.
[ARCHITECTURE.md](ARCHITECTURE.md) owns proposed boundaries;
[AUDIT-2026-10-15.md](AUDIT-2026-10-15.md) retains the earlier source audit.

## Current product integration

The Linux Rust entry point dispatches the unprivileged HTTP dashboard, the typed
control helper, the native harness launcher and descriptor-relative file actors.
Source: `crates/server/src/{api,helper,files,relays,native_proxy,telemetry,paths}.rs`.
`web/static/product.js` supplies owner sessions, read-only security status and
NAS/Storage. The legacy dashboard uses the same memory-only proof bridge. Package
lifecycle and the harness wrapper live in `deploy/package`; `tools/build-deb.sh`
builds the versioned Linux amd64 artifact. Native regressions live in
`tests/native` and `tests/package-*.sh`.

See [dated evidence](evidence/product-native-20261015.md) for executed tests and
release gaps.
