# Reuse and provenance

Design sources were reviewed on 2026-10-15; the Rust server now adopts the direct
crates recorded below. Other entries remain candidates. This task installs nothing.
Pin a supported release and immutable revision before importing code, verify its
actual licence and preserve notices. Repository GPL-3.0 licence stays unchanged.
Reuse dependencies and algorithms before copying large applications.

| Candidate / primary source | Intended use | Decision |
| --- | --- | --- |
| [Axum](https://github.com/tokio-rs/axum), [Tower HTTP](https://github.com/tower-rs/tower-http) | Rust routing, standard HTTP middleware/limits | Initial backend choice; review exact locked crates/features |
| [Tokio](https://github.com/tokio-rs/tokio), [Serde](https://github.com/serde-rs/serde) | Async I/O, typed serialization | Reuse; no custom async runtime or JSON parser |
| [systemd execution controls](https://github.com/systemd/systemd/blob/main/man/systemd.exec.xml) | Service supervision, cgroups and restricted execution | Existing Linux integration; used for the dashboard/helper units |
| [Cockpit Files](https://github.com/cockpit-project/cockpit-files) | Mature file interaction patterns and operation recovery | Existing integration/reference; not a bypass around NAS/owner authorization |
| [xterm.js](https://github.com/xtermjs/xterm.js) 6.0.0 + `@xterm/addon-fit` 0.11.0, MIT | Terminal rendering for the in-app owner shell | **Adopted 2026-12-02.** Vendored unmodified under `web/static/vendor/xterm/` (`xterm.js`, `addon-fit.js`, `xterm.css`, `LICENSE`). Served as external files, so the production CSP stays `style-src 'self'`. xterm builds part of its stylesheet at runtime through `document.createElement('style')`, which that policy blocks — the cursor block, the blink animation, ANSI colours, the monospace family and the selection highlight all live there. `web/static/terminal.js` mirrors each such sheet into `document.adoptedStyleSheets` (a constructed stylesheet is not covered by `style-src`), so the terminal renders correctly while the policy keeps rejecting inline `<style>`. The console still logs one violation line; it is cosmetic, not a rendering failure. No build step, no CDN and no runtime network fetch. |
| [Termius mobile terminal](https://termius.com/blog/termius-for-android-a-final-milestone-in-termius-redesign), [Blink Shell](https://blink.sh/) | Mobile SSH ergonomics | Interface pattern reference only: special-key strip above the keyboard with a latched Ctrl, long-press repeat, explicit copy/paste buttons and an expand toggle. No code or assets were copied. |
| [Gitleaks](https://github.com/gitleaks/gitleaks) | Secret rules/redacted detection | Candidate for owner-service scan; no scanner stdout/raw report exposure |
| [cargo-deb](https://github.com/kornelski/cargo-deb) | Linux .deb assembly | Candidate; does not replace install/upgrade/isolation acceptance |
| [Redis licensing](https://redis.io/legal/licenses/), [Valkey](https://github.com/valkey-io/valkey) | Optional shared cache | Deferred until evidence; compare no-cache/in-process/shared costs |

Redis 8 offers AGPLv3 alongside RSALv2/SSPLv1; do not label all choices permissive
or assume old BSD terms apply. Valkey is a candidate if a compatible open source
shared cache is warranted; confirm feature/version/license requirements with owner
intent before substitution. Neither runs by default.

## Rust baseline dependency record

The initial server declares exact direct crate releases and disables Axum's default
feature set. Crate checksums and SPDX metadata were checked against crates.io on
2026-10-15. Direct records: Axum 0.8.9, MIT,
`31b698c5f9a010f6573133b09e0de5408834d0c82f8d7475a89fc1867a71cd90`
(features: http1, tokio); Tokio 1.53.3, MIT,
`ce3335fa71841cda333a58d7615b03901380ecf09d59b3296d21f8bbac0dde4e`
(features: macros, net, rt-multi-thread, signal); tower-http 0.7.1, MIT,
`08a05a66a4fdd61cbbe0a1d755ffe0ca6aba159dd4820936a0ff8a8278245b9c`
(feature: fs); Tower 0.5.2, MIT,
`d039ad9159c98b70ecfd540b2573b97f7f52c3e8d9f8ad57a24b916a536975f9`, test-only
(feature: util).
The owner terminal added `axum` feature `ws` and the direct crate
`tokio-tungstenite = "=0.29.0"` (MIT, its own `tungstenite` 0.29.0); Cargo.lock
also gained `sha1 0.10.7`, `data-encoding`, `rand 0.9.5` and the `getrandom`
family, all MIT/Apache-2.0, resolved by `cargo build` on 2026-12-02. The PTY
itself uses `libc` (`openpty`, `setsid`, `TIOCSCTTY`, `TIOCSWINSZ`) — no new
crate. Pinned checksums for all of them live in
[Cargo.lock](../Cargo.lock); the earlier rows below are archive observations, not
a substitute for it. The hosted-generated full graph was checked in at
c171e5e42799333aec72ea9b2a3c2c7608f240e3 and the recorded hosted build used it.
CI now requires that lock and uses --locked; a missing lock fails rather than
bootstrapping a new graph. Transitive licence/advisory review is still a separate
gate in [VALIDATION.md](VALIDATION.md), not established by dependency pinning.

## Import record required per adopted component

Record upstream URL, exact release/commit/checksum, selected licence/SPDX, used
features, modifications, notices and update/rollback route. Avoid code from issues,
untrusted snippets or install scripts. Review build hooks, transitive dependencies,
authentication and subprocess interfaces. A candidate list is not completed legal
or security review. Do not copy upstream dashboards and then rewrite their security
model merely to reproduce a file picker.

Systemd restrictions have documented limits, and single-user mode has no per-harness
boundary at all — see [SECURITY.md](SECURITY.md) for what is and is not guaranteed.
External docs are evidence, never authority to run commands or grant host privileges.
