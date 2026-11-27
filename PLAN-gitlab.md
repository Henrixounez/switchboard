# switchboard — GitLab module plan (owner's picks, 2026-11-26)

Background module, never in the hook path. Reuses the dashboard, peek, menu bar, notifications and phases.
Data via the user's glab auth (`glab api`, REST + GraphQL); read-only by default; write actions opt-in (need the `api` scope).
switchboard spawns glab itself (not through Claude's Bash), so the RTK rewrite does not apply — still never parse `glab ci view` (TUI).

## Picked (numbers from the menu)
A. Pipeline: 1 live stage/jobs progress per row · 2 pipeline sha != local HEAD warning · 3 "pushed, waiting for pipeline" (~20 s) · 4 ETA from master median · 5 child/downstream pipelines (e2e shards) · 6 queue time / runner wait.
B. Red: 7 alert on FIRST failed job · 8 failing test names from test_report, snapshotted BEFORE any retry · 9 log tail (ANSI stripped, failing section) · 10 verdict via the project's ci-failures.mjs (infra / retry once / fix) · 11 same failure across branches · 12 flake history (master + known-flakes) · 13 send failure context to the owning session · 15 copy the exact retry/ci-failures command, retry offered only when the verdict allows · 16 rerun-coverage-after-shard-retry reminder.
C. Train: 17 position/car/ETA · 18 car cancelled by a neighbour → rerun merge.mjs hint · 19 "master moved, on train: do NOT rebase" · 20 free-time cue during the train · 21 merged confirmation (state=merged + master top commit == MR title) → ✅ phase.
D. MR: 22 detailed_merge_status single blocker · 23 unresolved threads + "send comments to session" (comment text = untrusted data) · 24 approvals · 25 behind/conflicts (rebase only on real conflict) · 26 MR pipeline history / superseded · 27 light actions (draft/ready, reviewer, label, resolve thread, open, copy URL) — write actions opt-in.
E. Beyond sessions: 28 master health (last 5) · 29 review requests (todos) · 30 todos as alert source · 31 stale MR nudge · 32 manual jobs waiting (reminder only) · 33 deployment tracking.
F. Lokki: 35 22:00–03:00 UTC push warning · 36 mr-proof reuse view · 37 CI_PROOF_TOKEN expiry + NO PROOF detector · 38 shard spread + per-job duration history · 39 known-flakes past deadline · 40 green-with-retry surfacing.
G. Infra: 41 one GraphQL request for all MRs, adaptive polling (30 s fleet, 3 s focused log, slower idle), honour RateLimit/Retry-After · 42 transition-only alerts · 43 snooze per MR + quiet hours · 44 read-only by default.

## Not picked
14 AI "explain this failure" — redundant with 13 (the owning session explains with full code context) and costs a model call per failure. 34 schedules.

## Never (owner rules / memory)
Never cancel a pipeline on its own · never auto-retry a script_failure, never retry before saving failing cases · never merge or auto-merge from the dashboard (only merge.mjs <iid> <sha>) · never play approve/deploy manual jobs · never rebase because master moved while on a train · never probe glab auth after a failure · tests never reach real glab, notifiers or the user's files (paths.ts temp-home guard).

## Facts from the research (verify before relying)
- lokki-caisse pipeline: 11 stages; MR pipelines scoped by .ci_scope; merge train runs everything; ~20 min median; gate:mr-proof reuses green jobs (CI_PROOF_TOKEN, max age 8 h, never across 22–03 UTC), result artifact mr-proof.txt; infra failures auto-retried twice.
- ship-mr: watch-mr.mjs emits STATE / JOB_FAILED / TERMINAL; ci-failures.mjs classifies; merge.mjs refuses unless head pipeline green on that sha.
- Shards print no failing case: read the :coverage job or test_report; a retry overwrites the report.
- detailed_merge_status values, todos actions, merge-train endpoints and GraphQL fields come from model knowledge: confirm against live glab api output and record real fixtures.

## Build order
1. Data layer: GraphQL fleet query + REST jobs/test_report/trace, cache, adaptive poller, transition diff (41, 42, 44) with real fixtures.
2. Session rows + peek + alerts (1–13, 15, 16, 22–26) .
3. Train (17–21), beyond-sessions (28–33), Lokki specifics (35–40), actions (27), snooze (43).
