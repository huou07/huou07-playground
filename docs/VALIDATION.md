# Validation and release contract

## Allowed environment

For the current product delivery, the owner explicitly authorized build, test,
deployment and application on the real Debian host, and on 2026-11-24 a security
audit plus a remediation phase (ufw rate limits, deletion of the abandoned
worker/agent-isolation code, narrowed password-required sudo, container runtime
migration, TLS in front of the VPN-facing services). No credential value may be
printed; permit reading secret-bearing paths only for a redacted, owner-authorized
check. Preserve all project data; do not create a VM.
This user scope supersedes the historical hosted-only restrictions below. See the
current live task section in [ROADMAP](ROADMAP.md) for exact evidence and limits.

The following hosted-only description records the earlier baseline policy. Its
no-live-host and guest-only clauses are superseded for this task:

Historically, product tests/builds/benchmarks/package lifecycle checks ran on
disposable GitHub-hosted Linux infrastructure. That environment remains useful
for reproducible CI evidence, but the current owner-authorized lane additionally
uses the actual Debian host over SSH and its installed Turtle Shell. Do not create a
VM for this live task. Source/CI evidence and live Debian evidence are reported
separately.

Current CI: framework structure/routing guard, legacy make check, locked Rust
format/Clippy/test/release/HTTP smoke, a redacted change-set secret scan, and
separate Python/Rust browser lanes. Tagging `vX.Y.Z` invokes
[the release workflow](../.github/workflows/release.yml), which reruns those
gates on the exact tag, audits the locked dependency graph, builds the `.deb`
twice on a fresh Ubuntu 24.04 runner, checks matching hashes, Lintian and package
lifecycle fixtures, then publishes the package, checksum, SBOM, license
inventory/notices, audit report and source identity. The workflow also accepts
`workflow_dispatch`: a manual run at a branch executes the same gates, audit,
build and Lintian steps, but derives a synthetic non-tag version, uploads the
package as a run artifact and skips the `publish` job, so a dispatch cannot create
a GitHub release or publish a version. The synthetic dpkg lifecycle lane is not a
full Debian systemd VM installation test.

## CI job coverage (added 2026-10-17)

| Job | What it actually runs | Limit |
| --- | --- | --- |
| `framework` | `tools/check-framework.py`, including the documentation-index gate | none known |
| `checks` | `make check`, Rust format, Clippy, workspace tests, release build, HTTP smoke | none known |
| `browser` | `make acceptance` for the python and rust backends | intercepted APIs; not real-backend parity. The rust lane runs `ux`, `product`, `rust-static` and `pwa` only: **Rust dashboard journeys are UNVERIFIED** because `dashboard.spec.mjs` never stubs the owner session and the Rust server requires PAM sign-in for the app registry it mutates (re-measured 2026-12-02 with `TS_E2E_BACKEND=rust`: 38 passed, and `dashboard.spec.mjs` alone still stops at the "Owner sign in" dialog). `pwa.spec.mjs` is Rust-only because the worker, the manifest type and the compression contract are decided by the server that ships; it stubs `/api/**`, so it needs neither PAM nor real telemetry. The offline reload it drives is a real `context.setOffline(true)` navigation, and the compression assertion reads the raw socket because Playwright decodes bodies. The former `#sidebar [data-route="system"]` failure is gone with the System route. |
| `package-lifecycle` | cargo-audit via `tools/release-audit.py`, `tests/package` unit tests, `tests/package-lifecycle.sh` (install, upgrade, corrupt-upgrade rollback, rollback, remove, purge in a disposable dpkg root), two identical `tools/build-deb.sh` builds compared by hash, Lintian. The fixture also asserts that the dashboard UI is **inside the artifact**: eleven `web/static` files are checked both in the built archive (`dpkg-deb --fsys-tarfile` + `tar -tf`) and in the installed root, and the packaged `dashboard.env` must set `STATIC_DIR=/opt/turtle-shell/current/web/static`. Until 2026-12-04 the package did bundle `web/static` but nothing checked it, so a build that dropped the files would have shipped a service answering no page. | synthetic dpkg root, not a booted Debian systemd host. The UI check proves the files exist in the package, not that the packaged service serves them — that needs the real host. |
| `native-isolation` | `tests/native/product.py` and `files.py` as root with synthetic owner/service identities | single-user only: no worker identities, no ACL policy and no broker lane exist any more; `workers.py` and `broker.py` went with the worker arrangement, `guard.py` with the detection removal on 2026-12-01 |
| `secret-scan` | pinned Gitleaks 8.30.1 with the shipped ruleset, redacted, over the commit range under review | the range, not the whole tree: a whole-tree scan reports the repository's synthetic test fixtures and any local lab cache, so whole-tree enforcement needs an owner decision |

Hosted execution, checked 2026-10-18:

- CI run `39054428135` (push, `f6580e4905ace4e1006aaa4ff5c3e5c426e41b43`) is
  green for every job in that revision's table and the aggregate `release-gate`.
  The `security-audit` job it also ran was removed on 2026-12-01.
- Release workflow dispatch run `39054436095` (same SHA) is green for the
  reusable `gates` jobs and the `package` job, and its `publish` job is
  **skipped**. It uploaded the artifact
  `ts-release-0.0.0-dispatch.f6580e4905ac` and created no GitHub release, so a
  dispatch exercises the build and audit gates without publishing.
- CI run `39042858735` covers the earlier revision `095603b8` and remains the
  record for the pre-contract tree.

Re-check the run for a later revision: a green run at another SHA is `STALE`, not
evidence for HEAD, and a skipped or not-run lane is never a pass.

See [IMPLEMENTATION.md](IMPLEMENTATION.md) for source coverage. The browser runner
selects the actual backend, uses a temporary apps registry/fixture app server and
intercepts several APIs; its pass does not prove Rust read parity or permissions/NAS.
Hosted Ubuntu tests do not establish Debian package or OS isolation acceptance.

## Evidence classes and current UI lanes

Use AEH's shared evidence contract when available. This repository maps its
existing words without rewriting history: implemented =
IMPLEMENTED; executed source checks = VERIFIED_SOURCE; actual ARIA assertions =
VERIFIED_SEMANTIC; completed browser journeys = VERIFIED_BEHAVIORAL; reviewed
screenshots/layout measurements = VERIFIED_VISUAL; real OS/package journeys =
VERIFIED_NATIVE. CI-verified/owner-accepted requires the corresponding exact-SHA
authoritative gates (ACCEPTED only within that scope). BLOCKED and UNVERIFIED
never mean PASS. A class does not automatically establish every preceding class.

The browser matrix runs the Python reference and actual Rust server separately.
Python retains the real registry/app journey. Both exercise synthetic UI
loading/error/retry, 360px keyboard navigation and representative dark/light
captures. Rust additionally proves actual health/static responses and requires
the unported metrics endpoint to remain an explicit 404. API-intercepted UI
behavior is not Rust read parity or security enforcement.

Failure traces and a small canonical screenshot set are uploaded for seven days,
bound to the CI run/SHA/backend. No full pixel golden suite or platform pixel
identity is required. Permissions/NAS and dialog focus acceptance remain
UNVERIFIED because those product surfaces do not yet exist. Mobile navigation
is tested as navigation, not advertised as an implemented permission dialog.

## Required gates as slices land

| Change | Gate and evidence |
| --- | --- |
| Framework | Hosted python3 tools/check-framework.py: links/anchors, navigation/router inventory, skill metadata and declared route-case schema; model selection/loading remains unverified |
| Rust baseline | Pinned toolchain: cargo fmt --all -- --check; cargo clippy --workspace --all-targets --locked -- -D warnings; cargo test --workspace --locked; cargo build --workspace --release --locked |
| API parity | Fixture comparisons with Python reference; errors/timeouts and limits included |
| Owner control | Auth/CSRF, replay, unauthenticated-API denial, absent-control-endpoint 404s |
| Launch | Actual DSH/Codex/OpenCode harness subprocesses on the owner-authorized Debian host: cleared environment, owner identity, redacted `--web` output; no mocked syscall results and no isolation claim |
| NAS/Storage | File integrity, quota/full disk, path races, cut/copy/paste, partial failures and unauthorized filesystem/API retrieval |
| UX | Existing plus new Playwright journeys, keyboard, 360px/desktop and dark/light screenshot review |
| Dependencies | Locked versions, reviewed origin/license, redacted secret scan, cargo audit/deny with documented exceptions. A crate that declares a license but publishes no text is covered only by a `MIRRORED_LICENSE_TEXTS` entry in `tools/release-audit.py` that must match the declared expression and a verbatim upstream document under `tools/license-mirrors/`; the gate fails again if either changes |
| .deb | Reproducible versioned build, lintian, install/upgrade/remove/purge and retained-data checks in disposable Debian VM |
| Release | Passed required gates for exact commit, artifacts/checksums/SBOM, honest notes and known limitations |

The current owner accepts a successful real Debian architecture/feature journey
for this task. Record kernel/runtime limitations alongside the evidence; do not
claim unmeasured energy or broader cross-platform acceptance. For other release
claims, CI and disposable systemd/DAC/namespace package acceptance remain separate
evidence classes. Unsupported capabilities are an explicit incomplete
gate, never a skip presented as a pass.
Start with Linux amd64 .deb; other Linux architectures need their own evidence.
Non-Linux platforms remain unsupported: macOS and Windows get no build, and
Settings shows no placeholder row for them.

## Framework checks and current executable entrypoints

The framework job is independent of product jobs. Its guard reads repository
text only; it does not import application code, start services, install packages
or contact host services. It checks declared routing cases in
[../tools/framework-routing.json](../tools/framework-routing.json); these are
declared positive/subtle/negative/no-skill expectations, not live model
routing results. Validate actual selection and output separately through the
current session loader before claiming discovery or promoting a skill.

Existing hosted entrypoints are `make check`, `make acceptance`, the pinned Rust
commands in [CI](../.github/workflows/ci.yml), and
`bash tests/rust-smoke.sh target/release/ts-server`. The live owner task also
authorizes real Debian build/deploy and browser journeys.
Missing Cargo.lock is a gate failure. Browser acceptance must be extended to a
real Rust backend as each API slice lands; a Python-only pass cannot close P1.

Retain sanitized raw measurements/reports as CI artifacts with source SHA,
workload/toolchain identity, job/run URL, units and sample duration. Link these
from ROADMAP rather than copying result tables into every contract. Publish only
synthetic paths/data; no real credential, NAS or owner host inventories.

## Adversarial fixture matrix

Create fake secrets and private directories inside the CI guest, never copy host
data. Test unauthenticated access to every private route (401), the removed control and
security endpoints (`/api/setup/workers*`, `/api/control/*`, `/api/security/*` → 404),
forged API/socket/helper requests, missing or replayed CSRF and ticket values,
cross-origin Origin headers, escaped paths, symlink/hardlink aliases, `..`
traversal, inherited descriptors and /proc access, and stale cache.
Run real positive owner journeys so a deny-all bug cannot pass.

Private NAS acceptance includes owner login, ticket-bound upload/preview/download
with hash match, cut/copy/paste, continued owner access, and rejection of
ticket-less retrieval. No secret values in screenshots, logs or uploaded artifacts.

## Performance and energy

Use identical fixture dataset, workload, runner/guest configuration and sample
duration for Python/Rust comparisons; record commit, toolchain, warm/cold state,
concurrency and raw sanitized measurements. Hosted-runner variance requires
repeats and declared tolerances. Existing PERFORMANCE.md is historical, not CI baseline.

Measure at least idle browser closed, Home open, Permissions/Storage navigation,
directory pagination and streaming upload/download. Record p50/p95 latency,
throughput, peak/RSS memory, CPU time, wakeups if available, storage writes and
background subprocesses. Include helper, collectors and optional Redis, not just
the dashboard PID. Hash-check transfers and assert memory does not grow with file size.
Bound operation concurrency and test cancellation/backpressure.

Initial targets are hypotheses, not achieved values: no overlapping UI requests;
no scanning while idle; zero recurring health subprocesses with no subscribers;
a small-file warm API p95 no worse than reference within declared runner noise;
bounded transfer buffers and no material idle CPU/memory regression. Establish
numeric resource/latency budgets from the first reproducible CI baseline before
accepting optimization claims. A regression needs user benefit and an explicit
tradeoff, not merely cleaner code.

CI can measure CPU cost but cannot prove electricity savings on the owner's machine.
If later authorized, measure joules for fixed work and idle watts over matched
intervals on actual hardware. Distinguish CPU package from whole-machine energy.

## Package lifecycle and data protection

In the disposable Debian guest, create synthetic owner configuration, session
state and NAS data with known hashes before testing upgrade/removal. Install
protected binaries/units outside anything the owner's own harness tree can write;
package scripts must not execute a checkout or checkout-controlled configuration
with privilege. Check
fresh install, interrupted/failed upgrade, schema backup/restore, rollback,
remove and purge. Remove must preserve user data; purge may remove package-owned
configuration but must not silently delete NAS/workspaces, owner credentials or
unrelated services. Destructive user-data deletion is a separate explicit owner
operation, not an uninstall side effect. Verify retained hashes and the owning
account after each lifecycle transition. Legacy deploy scripts are not the future
.deb lifecycle proof.

## Disposable OS lab

The local guest lab was removed on 2026-12-01 together with its `.h07p-dev`
work directory (2.6 GB of qcow2 overlays, a second cargo target tree and
checkpoints). It never produced an acceptance result: the recorded preflight
found no reviewed base image and no KVM access for this account, so it never
booted a guest.

Package lifecycle and adversarial-API coverage now runs in the hosted CI jobs
(`package-lifecycle`, `native-isolation`, `browser`) against disposable runners.
A local guest remains an option if hosted evidence ever proves insufficient, but
it must be rebuilt from scratch under the review rules recorded in this document's
history and it must not carry an isolation claim the product does not enforce.

## CI trust and publication

Pin actions to reviewed immutable commits. Default GITHUB_TOKEN contents: read;
pull requests never receive release tokens, owner credentials or privileged host
connections. Privileged fixture tests in disposable hosted machines contain no
secrets. Do not use pull_request_target to execute untrusted source.
Future release job alone receives contents: write and runs from a trusted exact
commit after gates; do not run release credentials against arbitrary PR code.
Publish Linux .deb/checksums and source provenance to the existing Turtle Shell repository.
This framework change does not create a fake binary release. Installation on the
owner's host remains a separate owner request.

`make check` now runs `tests/package/` as well: the directory is importable, so `unittest discover -s tests` reaches the package lifecycle fixtures (131 tests total).

`make check` also runs the Rust workspace now (`cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets --locked -- -D warnings`, `cargo test --workspace --locked`), so the verify gate fails on a compile error instead of passing on a Python-only tree. `tools/cargo-env.sh` resolves `CARGO_HOME`, `CARGO_TARGET_DIR` and `PYTHONPYCACHEPREFIX` to writable locations for the calling uid, which lets the Hub run the gate as a worker that does not own the checkout; `tools/acceptance.sh` reports `UNVERIFIED` when its target directory cannot be written instead of surfacing a cargo permission error.
