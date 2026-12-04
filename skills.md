# Turtle Shell skill routing

Choose the smallest matching procedure; a catalog does not preload skills.
Canonical shared catalog: the AEH control workspace's preserved catalog at
`~/AEH/docs/writing-agents-md/shared-skills-catalog.md`, with bodies in
`~/AEH/skills/` (host reference only; not a portable CI dependency and not
proof of session discovery).
Shared bodies remain system-owned; project bodies remain in this repository.
System links are optional host references, not portable CI dependencies.

## Shared system skills

| Skill | Use for | Exclude / neighboring route |
| --- | --- | --- |
| code-investigate | Locate code, callers, change impact or investigate a bug | Simple listing or an already grounded edit |
| project-bootstrap | Onboard/organize a project or selective migration | Routine implementation or status |
| project-steward | Project status, next task, brief/handoff, readiness or cost | Actual failing-check diagnosis; standalone prompt rewrite |
| verify-debug | Diagnose a failing test/build/runtime check or requested verification | Prose-only changes or status-only requests |
| sustained-repair | Grounded repeated failures or unfinished work spanning sessions | One failing check; no blind retries |
| security-review | Scoped auth/isolation, dependency/import, commit or release trust review | Trivial wording or correctness debugging |
| skill-maintainer | Instruction/skill organization, routing misfires or maintenance | Ordinary product implementation |
| ui-ux-review | New screen/flow, interaction/navigation or UX/accessibility review | Backend-only changes or one CSS value |

The table follows the canonical shared catalog inspected on 2026-10-15.
It describes routing candidates, not this session's exposed DSH skill names.

## Project skills

| Skill / body | Use for | Exclude / neighboring route |
| --- | --- | --- |
| [ts-files](.agents/skills/ts-files/SKILL.md) | NAS/Storage operations, safe previews, transfer recovery and file UX | Generic navigation or isolation-only work |
| [ts-efficiency-ci](.agents/skills/ts-efficiency-ci/SKILL.md) | Rust parity migration, resource costs, hosted CI and .deb acceptance | Routine docs/prompt edits |

Use a project procedure for its specific contract and a shared procedure only
when another boundary applies: file UX may need ui-ux-review; OS isolation may
need security-review; an actual failed gate belongs to verify-debug.
Do not load all of them for every task or duplicate shared bodies locally.

## Prompt artifacts

Hub-local prompt-assist is the candidate for an explicit task, handoff, corrective,
review or compression prompt. It is not a shared system skill and is not installed
in Turtle Shell. Load it through DSH only if the current session exposes that exact name.
If unavailable, report the limitation and use the Hub's prompting documentation
as reference guidance; do not claim a successful skill load.

## DSH tooling skills

These are exposed by this harness's global catalog, not by this repository.
They do not replace a project or shared route above; they supply a library or a
lens when one of those routes opens the matching surface.

| Skill | Use for | Exclude / neighboring route |
| --- | --- | --- |
| rust-best-practices | Writing, reviewing or refactoring Rust crates, modules, types, errors and async code | Design-only work; rust-review when the reader decides what to fix |
| rust-port | Porting Python/JS/TS behavior into idiomatic Rust while preserving it | greenfield Rust with no source behavior to match |
| rust-review | Prioritized Rust review report citing the rule each finding breaks | Writing the fix; ts-efficiency-ci for measured parity/CI acceptance |
| ui-ux-pro-max | Design system choice: style, palette, font pairing, chart and stack rules through design_recommend/design_search | Visual/interaction governance; ui-ux-governance for the interface contract |
| ui-ux-governance | Designing, changing or reviewing a user-facing interface or flow | A single token/CSS value; backend-only changes |

`ui-ux-pro-max` is used through its three tools, not by hand-copying the library:
`design_recommend` for a new screen, `design_review` against the UX checklist and
`design_search` by domain or stack. Its output is a candidate, not an approval —
[UX.md](docs/UX.md) still owns the preserved design, and a recommendation that
contradicts it loses.

## DSH tool router

This harness already runs `dsh-tool-router` (installed in
`~/.dsh/profiles/web/node_modules/dsh-tool-router`, config in that profile's
`cordis.patch.yml`). It is why the direct tool list here is short: every tool
except `bash`, the five context-management tools and the router gateways starts
out deferred, and `tool_search` / `tool_load` / `tool_call` disclose it to the
request that needs it. `skill_search` replaces the durable skill catalog message.

On the first request in a working directory, call
`project_init({ tools, skills })` with the tools and skills this repository
actually needs, then keep working. The selection is stored per directory in
`~/.dsh/tool-router/projects.json`; later searches default to it and
`scope: "global"` reaches the whole catalog. Whatever is used globally joins the
selection, so write the list deliberately once instead of expanding it by
accident. `project_init({ replace: true, tools: [], skills: [] })` clears it.

Do not install a second router, defer `compress`/`decompress`/`search_context`/
`acp_status`/`acp_cache` (billion-context compresses only while `compress` is
declared on the wire), or edit the installed package in place — the profile
bundle owns that file, and a local edit is lost on the next profile update.

## Availability and loading

Use the current session catalog and loader. DSH catalog entries use the current
DSH skill tool/exact exposed name; native skills use their native mechanism.
Do not reuse old DSH catalogs, copy connection identities or copy DSH bodies into
private native directories. Readable files do not prove discovery or activation.
If a needed procedure is unavailable, report that fact; project docs remain
retrievable references, not a substitute claim that a skill was loaded.

The machine-readable [routing cases](tools/framework-routing.json) exercise the
same intent boundaries structurally in hosted CI. They declare expected routes;
this is not proof that a model selected or loaded them.

## Representative routes

| Request | Route |
| --- | --- |
| "Who calls the metrics collector?" | code-investigate |
| "Write but prevent deletion in this folder" | ts-files; single-user mode has no per-harness operation mapping |
| "Preview uploaded HTML safely" | ts-files; security-review if preview trust changes |
| "Cut across filesystems failed halfway" | ts-files; verify-debug for observed check failure |
| "Port health/static to Rust" | ts-efficiency-ci |
| "Add Redis because it is faster" | ts-efficiency-ci; require comparison evidence |
| "Instructions/routes are wrong" | skill-maintainer |
| "Rewrite the implementation prompt" | prompt-assist if exposed; otherwise documented limitation |
| "Change one accent value" | No project skill needed |

Structure/link checks do not prove live routing, loading or product acceptance.
Record observed selection/output before promoting candidates or claiming discovery.
