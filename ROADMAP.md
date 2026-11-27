# switchboard — roadmap and standing decisions

Durable notes for whoever picks switchboard up next (human or agent). PLAN.md and PLAN-gitlab.md are the plans from before the build (2026-11-26): history, not a description of current behaviour. The README describes what exists.

## State (2026-11-27)
- Core (sessions, alerts, tabs, phases, dashboard, menu bar, cost, history) and the GitLab module (every item picked in PLAN-gitlab.md) are built; 496 tests green.
- 2026-11-27: the owner approved the visual mocks: a Board tab (flight strips, six-station track, release lines; `dashboard.landingTab`) and the day timeline (T). Both built from caches only, no new GitLab call.
- Since the plan: todos limited to the user's own MRs (`gitlab.todos`: own | all | off, default own); ↑/↓ navigation and a peek panel on the GitLab section lines of `sb dash`.

## Next
1. Try `sb dash` during a real ship-mr flow (pipeline progress, red alert, train, merged ✅) and fix what shows up.
2. GitLab section: lines past the first 8 are not selectable (scroll the section or let it grow).
3. Child pipelines are counted only; fetch their jobs for the e2e shards.
4. Following a job log re-downloads the whole trace every 3 s; use a byte range.
5. Add a TypeScript compiler as a dev dependency so the repo can typecheck itself (today a typecheck borrows lokki-caisse's tsc).

## Later (owner set aside)
- Answer a needs-you session from the dashboard (menu item 27).
- A floating always-on-top panel (item 30).
- Phone push notifications (item 19).
- GitLab "explain this failure" as an on-demand peek key only. Never automatic: it costs a model call per failure and duplicates sending the failure to the owning session.
- GitLab schedules (item 34): not picked.

## Not yet verified live
- Phase transitions through a real ship-mr flow; opening a new tab via System Events.
- GitLab write actions (draft/ready, reviewer, label, resolve thread): tested with a fake runner only, never against GitLab. They are off by default (`gitlab.writeActions: false`).
- The Board and the day timeline on a real day's events.jsonl and link ledger (tests and renders use shaped fixtures); whether the timeline's master lane is useful with the 5 pipelines the watcher keeps.
- A merge-train car dropped by a neighbour (no real fixture yet); runner wait from `queuedDuration` on pending jobs.

## Standing decisions — do not re-argue without a new reason
- **Never** cancel a pipeline, auto-retry (a script_failure or anything else), retry before saving the failing cases, merge or auto-merge from switchboard (merging goes through the project's merge command only, copied for the user to run), play an approve/deploy manual job, suggest a rebase because master moved while on a train, or probe glab auth again after a failure.
- **Manual retry of a failed non-shipping job is allowed since 2026-11-27** (owner decision): only `r` on a failed job in sb dash's GitLab tab, confirmed with `y` on a line naming the triage verdict, with `gitlab.writeActions` on; manual jobs and jobs whose name or stage says deploy / approve / release / version / publish / promote are refused; the job is re-read before the POST and refused if it changed; every attempt leaves a `job-retried` audit line in gitlab/events.jsonl. Never from the attention queue, a channel, an `sb` subcommand or any automation. Auto-retry, cancel, merge and play stay forbidden.
- GraphQL mutations are refused always; REST writes need `gitlab.writeActions` and pass a path allowlist that excludes merge, rebase, play, cancel, pipeline retry and train endpoints; the only job write is `POST projects/:id/jobs/:id/retry`, matched whole.
- Tests never reach the real glab, notifiers, terminals, `afplay`, `~/.claude`, the statusline script, SwiftBar prefs or the installed copy: `paths.ts` gives a temp home under `NODE_TEST_CONTEXT` and the backends do nothing. Two incidents led to this: tests posted real notifications, and a rehearsal uninstall stripped the real statusline tee.
- Hooks run the installed copy (`~/.local/share/switchboard/app`), never the repo. Deploy only with `sb self-update`, which runs the tests first.
- switchboard owns the tab title (`CLAUDE_CODE_DISABLE_TERMINAL_TITLE=1`). The real session name changes only on SessionStart / UserPromptSubmit, a limit in Claude Code's docs.
- 🧪 harden is shown only for a full `check:changed` (without `--no-tests`), coverage, mutate and screenshot runs. Review agents, single specs and focused e2e are Build work.
- Name: switchboard / `sb`. Lokki is a pun on the French "location", so no bird or Finnish themes.
- Built-in picker, no fzf dependency. Haiku summaries off by default (they cost a model call).
- Accepted cost: PostToolUse is a sync hook on every tool call, Code Mode inner calls included (~45–70 ms each). It can be limited to needs-you detection if that ever matters.
