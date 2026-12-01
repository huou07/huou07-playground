# UX contract

## Preserve the established design

Reuse web/static/style.css and navigation.css tokens: dark green surfaces,
green accent, light theme, compact panels, sidebar, branding and visible focus.
Keep existing route names. Files becomes NAS; Storage remains host storage.
Add one Permissions route rather than scattering security controls across pages.
Do not introduce a frontend framework or replace branding for this work.
Source inspection is not visual acceptance; capture desktop and 360px CI screenshots.

Primary user is the machine owner using mouse, keyboard or touch. There is no
second UI for another principal: single-user mode has one account.

## Dashboard telemetry

The home dashboard samples the host once per refresh and renders one card per
metric: CPU, RAM, Storage, GPU, Swap, CPU power and Fan. Every card follows the
same three surfaces — headline value, a one-line note naming the source, and a
progress bar when a percentage exists. The Fan card headlines the fastest
tachometer reading in RPM and notes every fan with its kernel label; the Machine
panel repeats the per-fan detail. A host with no fan sensor shows `N/A` and a
reason, never `0 RPM`, because a stopped fan and a missing sensor are different
claims. Metric cards are independent of each other: hiding one through Settings →
Visible metrics must leave the rest of the sample and the refresh cadence intact.
Fans ride the existing `/api/metrics` payload, so adding them costs no extra
request or mobile data.

## Security journey

Page header: `Revision N · single-user host`, one line stating that every harness
runs as the owner with no worker account, ACL layer or broker approval, and a
warning that a same-UID harness can read whatever the owner can read. A collapsed
`Reported capabilities` block prints the backend's own capability JSON, and the
page footer lists the audit history (`displayDate(at) · event`, newest first).

Toolbar: a single **Auto Detect** button. There is no Security Level selector, no
Block/Allow rule editor, no approvals queue, no Apply/rollback control and no
worker setup dialog — those endpoints (`/api/control/apply|rollback|approve`,
`/api/setup/workers*`) return 404 now.

Auto Detect opens a dialog with scope (default `/`), a Browse control that can
take typed absolute paths, and an opt-in bounded content scan. Results list each
finding as `path` plus `reason · Confidence: …`, then skipped/unknown items, then
the note that detection grants, revokes and enforces nothing. Nothing is applied;
the scan is advisory and the UI must not imply otherwise.

Credential Guard keeps its watch roots and log-cleanup flow unchanged: canonical
absolute directories, bounded inotify coverage, skips protected stores and
pseudo-filesystems, per-log preview plus explicit confirmation before replacement.
Owner-only throughout.

The Credential Guard watch roots accept canonical absolute directories anywhere
on the host. Traversal is bounded by the inotify folder/watch limits and skips
protected stores and pseudo-filesystems. Cleanup roots may also be anywhere, but
must be owner-owned and outside protected stores; each log still needs a preview
and explicit confirmation before replacement.

Auto Detect has Block / Allow modes, scope picker and Start/Cancel controls.
Results show reasons/confidence/skipped items, selections and "Review selected".
No content previews, secret values or default Select All/auto-apply.
Allow suggestions warn "No known sensitive marker". Show zero-results and partial
scan states. Owner confirmation lists only selected changes and their effects.

## Files and Storage

Shared small file-browser component, distinct data adapters and authorization.
Breadcrumbs, back/up, sortable paginated list, selection count and keyboard context
menu. Path input/copy path lives in Storage and path picker; NAS uses its logical
root without exposing host topology to unauthenticated callers.

Primary toolbar: New folder, Upload, Download; contextual Rename, Cut, Copy, Paste.
Paste shows destination and collision choices; default skips conflicts. Cross-device
moves explain progress and remaining source. Clear clipboard state after a completed
cut, preserve it on partial failure with per-item results. Uploads support cancel and
never show a corrupt partial file as complete. Drag/drop has equivalent buttons.

Preview drawer/dialog: close returns focus to selected row; bounded text, lazy
images, video controls with no autoplay; unsupported formats offer Download.
Show total/used/free/available filesystem space with units and sampling timestamp
in Storage. Distinguish free blocks from space available to the browsing identity;
explain reserved space instead of displaying four ambiguously labelled numbers.
Network errors, permission denied, vanished objects, quota/full disk and unsupported
operations have specific recoverable states. Empty directories offer New folder.

## Acceptance

Test loading, empty, partial, success and failure states for each new journey.
Keyboard focus must enter/leave dialogs correctly, Escape cancels, async status uses
aria-live, names describe actions, mobile targets are usable, narrow screens do
not overflow. Respect reduced motion and preserve light theme. Do not persist owner
tokens or private file contents in localStorage. UI preferences may remain there.

Playwright assertions and screenshots are CI regression evidence. Human owner
acceptance of look/feel and real-device video support remains separately recorded.
