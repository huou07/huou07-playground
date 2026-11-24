# Security contract

## One arrangement: single-user

H07P runs in exactly one arrangement on this host: **single-user**. Every harness
(the DSH, Codex and OpenCode coding agents), the dashboard and the control helper
all run as the owner account (`huou07`, uid 1000). There are no worker accounts,
no ACL policy layer, no per-harness UID boundary and no broker approval queue.

The managed-worker arrangement that earlier revisions of this document described
(Landlock confinement, `setfacl` policy, `h07p-dsh.service`/`h07p-opencode.service`
worker units, typed peer-checked IPC, approval-gated broker operations) was
deliberately removed by the owner. Its code is gone: `crates/server/src/broker.rs`,
`crates/server/src/worker_setup.rs`, the `h07p-server request|redeem` CLI, the
`/api/setup/workers` endpoints and the ACL half of `crates/server/src/sandbox.rs`
no longer exist. Do not reintroduce worker-isolation claims in docs, UI copy or
acceptance tests without also reintroducing the enforcement code.

What still exists is the **harness launcher**: `h07p-server worker dsh --web` and
`h07p-server worker opencode --web` (see `crates/server/src/sandbox.rs`) start the
agent processes with a cleared environment, owner identity, and, for `--web`,
stdout/stderr piped through the redacting stream in `crates/server/src/redact.rs`.

## What single-user mode does and does not guarantee

Guaranteed by the control plane:

- Only the owner can authenticate to the dashboard, and only through PAM
  (`crates/server/src/helper.rs` `authenticate()`); the app stores no password.
- Private APIs require a live session row plus a matching `X-H07P-CSRF` header and
  an accepted Origin (`crates/server/src/api.rs` `gate()`, `origin_ok()`).
- Sessions are 32 random bytes, stored only as SHA-256, cookie `h07p_owner` with
  `HttpOnly; SameSite=Strict; Path=/` and `Secure` when `H07P_HTTPS=true`.
- File downloads and previews use single-use, identity-bound tickets with a TTL;
  the general owner credential is not placed in a URL.
- Path resolution is descriptor-relative with `O_NOFOLLOW` and rejects `..`
  (`crates/server/src/files.rs`).
- The control socket is owner-only (`0600`) and the helper rejects peers that are
  neither root nor the owner (SO_PEERCRED check in `helper.rs` `client()`).

**Not** guaranteed, by design:

- A harness process running as `huou07` can read every file `huou07` can read,
  including `~/.config/huou07-playground/*.env`, `~/.config/litellm/*`,
  `~/.config/omniroute/omniroute.env` and the owner NAS.
- A harness can copy those bytes anywhere it can write. Revocation cannot erase
  copies already made; do not promise retroactive confidentiality.
- Credential Guard (`crates/server/src/guard.rs`) **detects and cleans recognised
  secret signatures** in harness output and in scans. It is a detector, not a
  sandbox, and it cannot stop a same-UID process from reading a secret file.
- There is no privilege separation between the dashboard, the helper and a harness.
  All run as uid 1000, which is also in the `sudo`, `docker` and `render` groups.
  Application containers run under Kiri as uid 1000 explicitly (`--user 1000:1000`)
  because Kiri has no user-namespace mode; a Kiri container started without
  `--user` would run as host root.

The threat model therefore is: trust the owner and the installed control plane;
distrust imported content, scanned results and any third-party process the owner
runs. Kernel/root compromise and a cooperating owner are out of scope.

## Immutable boundary

Even though policy editing is gone, the helper keeps a compiled registry of
locations it always treats as sensitive (`crates/server/src/sensitive.rs`,
`immutable_roots()`/`private_roots()`/`readonly_roots()` in `helper.rs`). Guard and
Auto Detect use it so detection cannot be talked out of protecting
`/etc/huou07-playground`, `/var/lib/h07p-control`, the owner NAS and known
credential file names. It is a detection input, not an enforcement mechanism.

## Auto Detect

`POST /api/control/scan` runs with owner authentication and is the only surviving
`/api/control/*` operation besides `status`. Default scope is `/`; metadata
detection comes first and bounded content scanning (Gitleaks, when installed) only
runs when the owner opts in for that scope. Results carry paths, reasons,
confidence and skipped/unknown state — never snippets, matched bytes or
secret-derived hashes. Findings are advisory: nothing is applied, because there is
no permission layer to apply them to. Reports are owner-only.

## API and preview boundary

Independent owner authentication, private session storage, CSRF protection and
request authorization are prerequisites for all private APIs. Do not trust local
source IP, the Origin header alone, a workspace parameter or a caller-supplied UID.
The helper checks socket peer identity; the web session carries its own proof.

The listener refuses to bind anything but loopback (`crates/server/src/main.rs`);
device-bound relays are the only way a VPN peer reaches a service, and relays add
no authentication of their own — they forward to the app, and the app authenticates.
Treat any relayed port as a service that must defend itself.

Text previews are escaped and rendered as text. HTML/SVG and other active content
download instead of rendering; images and video use size-bounded, Range-limited
reads with no autoplay. Responses carry `Cache-Control: no-store`,
`X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and a strict
same-origin CSP (`crates/server/src/api.rs` `security()`).

## Transport

The dashboard and the control helper speak plain HTTP on loopback. HTTPS for VPN
peers is terminated in front of everything on `10.8.0.1` by Caddy
(`deploy/caddy/Caddyfile`), which publishes all nine tunnel ports with
`tls internal` and proxies each to its loopback service. Plain HTTP on that
address is refused, so an owner password never crosses the HTTP hop inside the
WireGuard tunnel — the tunnel protects the wire, not the HTTP layer.

Two consequences matter operationally:

- `H07P_HTTPS=true` must be set for the session cookie to carry `Secure`. It is
  part of the single-user installer and the packaged `dashboard.env`, not a
  manual step.
- The terminator uses Caddy's local CA. Its root is installed in the host trust
  store (`/usr/local/share/ca-certificates/h07p-caddy-root.crt`), and any client
  of `https://10.8.0.1:<port>` must trust that root or accept a certificate
  warning; leaf certificates are IP-SAN only and short-lived. The relay guard
  verifies certificates deliberately, so a stale or replaced certificate counts
  as unreachable rather than healthy.

Services still authenticate themselves. TLS in front adds no authorization: the
terminator forwards to the app, and the app decides. HSTS is deliberately not
sent, because HSTS on `10.8.0.1` would cover every port on that address and a
stale entry is hard to undo on a tunnel-only entry point.

## Verification

See [VALIDATION.md](VALIDATION.md) for what is actually exercised. Unit tests of
detection logic are necessary but cannot establish isolation, because there is no
isolation to establish in single-user mode.
