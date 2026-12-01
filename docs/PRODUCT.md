# Product contract

## Outcome and scope

Turtle Shell is an open source, compact Linux web control panel for one owner to manage
their machine, isolate coding agents and privately manage files. Keep the current
design language. Ship Linux .deb first; other platforms display "Coming soon".
Rust is the target implementation for backend and OS integration. Support customization through documented configuration,
UI preferences and versioned policy templates. Extensibility starts with typed
internal adapters and versioned APIs; add extension boundaries for demonstrated
callers rather than a speculative plugin daemon or platform.

Optimization must preserve owner authentication, private NAS, honest credential
reporting and safe data handling. Single-user mode has no worker credential
separation to preserve: harnesses run as the owner and can read owner files. Web-app discovery, shortcuts and VPN exposure
preserve each application's existing login behavior. Do not introduce passwords
or an authentication proxy for apps that have no existing password. Supported
password export/change is a separate explicit owner action for existing app logins.

The earlier preparation-only restriction is historical. The owner's 2026-10-16
task explicitly authorizes implementation, deployment and acceptance on the real
Debian host through the Turtle Shell GUI; see [VALIDATION.md](VALIDATION.md) and
[ROADMAP.md](ROADMAP.md). No VM or synthetic credential is authorized for that
live acceptance.

## Permissions

An owner can browse or type any canonical absolute workspace and file/folder path,
choose Block or Allow, and customize list/read/write/create/delete/execute
permissions, recursive scope and any expiry. "Use" must expand into the concrete
operations, not an unexplained checkbox. Blocked targets are labelled Private.
Blocks always override overlapping Allows and can be removed in the rule list.
Default private stores and detected sensitive targets remain denied under broad
Allows. An exact private-file exception requires a warning acknowledgement and a
second Apply click. Show effective rights, inherited rules, conflict reason and
enforced status. Offer a dry-run impact view, apply, audit history and rollback.

Auto Detect Block finds candidate passwords, credentials, API keys, permission
configuration and other sensitive files within an owner-selected scope.
Auto Detect Allow proposes ordinary files. Never expose matching contents.
Unknown, skipped, unreadable and possibly sensitive items are not "safe".
The owner selects what to block/allow and explicitly applies; scans never
silently grant access or block new files.

Security Levels, ACL rules and approval-gated broker operations were removed with
the worker arrangement. The security view now reports status and audit history and
hosts two advisory tools: Auto Detect (metadata/content scan producing paths and
reasons) and Credential Guard (detected-and-cleaned secret incidents). Neither
enforces anything, because there is no permission layer left to enforce. See
[SECURITY.md](SECURITY.md) for the same-UID limit this implies.

## Files: private NAS

Files becomes an owner-only NAS area with folder creation, upload/download,
rename, cut/copy/paste and previews for text, images and video. No SMB/NFS daemon
is required for the first web NAS; future protocols must preserve the same boundary.
Display a Private badge and the actual access status; do not claim isolation the
host does not provide. NAS bytes are protected by owner authentication and ordinary
`0700` ownership, not by an ACL layer, so a process already running as the owner
(a harness) can read them.

Preview bounded text safely, render images and stream browser-supported video.
Unsupported formats offer download and an explanation. Never execute documents
or silently transcode large videos. Uploads show progress/cancel, use atomic
finalization, quotas and explicit conflict choice. No overwrite by default.
Copy/move has destination confirmation, progress and partial failure recovery;
cross-filesystem moves remove the source only after verified durable destination.
Cancel cannot claim to undo a completed move. Any permanent deletion is explicit.

## Storage: host browser

Storage shows actual mounted filesystem total/used/free/available capacity with
GB/GiB labels, and browsing subject to owner OS rights. Include previews, rename,
cut/copy/paste, path copy and accessible navigation. Do not imply full host access
from a listing. Private NAS content uses the NAS service; Storage must not become
an alternate unauthenticated gateway. Host modifications require owner authentication and
scope validation; no arbitrary root shell backend.

## Acceptance journeys

1. Unauthenticated callers get 401/404 on every private route, including the removed
   `/api/setup/workers`, `/api/control/apply|rollback|approve` paths; the owner
   reaches the same routes with a session plus CSRF.
2. Auto Detect classifies synthetic secrets without leaking values; cancellation,
   skipped files and false positives are visible. Nothing changes, because a scan
   has nothing to change.
3. The security view renders audit history read-only and exposes no rule editor,
   worker toggle, approval queue or apply control.
4. Owner uploads a file into NAS, previews/downloads it with matching hash, creates
   and renames folders, copies and moves across fixtures. Unauthenticated or
   ticket-less requests cannot retrieve bytes through API, preview or cache.
5. Storage browses permitted host fixtures, reports filesystem capacity, copies a
   path and handles permission errors and destination collisions without data loss.
6. Existing navigation, app links, preferences and telemetry survive Rust migration;
   desktop/mobile keyboard flows complete with no unhandled console errors.
7. CI compares idle/open/transfer resource use and latency to a reproducible baseline.
   New .deb installs/upgrades/removes in an isolated Debian VM without deleting data.

Passing mocked checks is not OS or owner acceptance. Record each journey's observed
CI evidence and explicitly state missing human/hardware acceptance.
