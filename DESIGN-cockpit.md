# switchboard cockpit — design (final, reviewed 4 rounds)

## Context (facts, not up for review)
- switchboard: personal macOS tool, one user (a senior dev) running 3–8 interactive Claude Code sessions, each in its own Terminal.app tab, plus GitLab MRs with pipelines and merge trains (lokki-caisse monorepo: build/test/e2e stages, e2e sharded into ~8 jobs, child pipelines).
- Today: \`sb dash\` is a flat list of session rows (glyph, phase emoji, title capped 30 cols, detail, age, project, ctx%, cold-cache, cost, MR badge), an optional "peek" panel (toggle, shows transcript tail incl. raw tool-call JSON), a "GitLab" section of ≤8 lines under the list (master health, reviews, todos) that the cursor walks into, and a one-line footer of ~25 keys that gets cut at 180 cols.
- Tech: Node 24 TypeScript, zero runtime deps, no build step, hand-rolled ANSI renderer (alt screen, diff redraw, 1 s tick), pure reducer for keys (well tested). Must stay zero-dep.
- Data already available locally (written by a read-only GitLab watcher): per MR: head pipeline → stages → jobs (name, status, startedAt, finishedAt, queuedDuration, duration, retried, allowFailure, manual), downstream pipelines (status only), merge-train car (position, status, ETA from history), approvals, discussions, draft, conflicts, labels, reviewers; REST jobs with ids + failure_reason; job traces (tail); JUnit test report failing cases; job duration history (success jobs); master/default-branch pipelines; deployments; todos; known-flake list; events log (pipeline-started, job-failed, train-position-changed, …). Per session: state (working/needs-you with reason/done/idle/stuck/failed), phase (exploring/building/harden/accept/shipping/red/conflicts/merged/parked), context tokens, cost, cold-cache minutes, worktree, dev-stack ports, HANDOFF next step, transcript.
- Standing decisions (PERMANENT): never cancel a pipeline, auto-retry, play manual/deploy jobs, merge or auto-merge from switchboard (merge command is copied for the user), suggest rebase while on train. GitLab writes (draft, reviewer, label, resolve thread) only behind gitlab.writeActions. No automatic model calls.
- Owner likes mprocs (lokki-caisse dev:tui): stable left list / right detail pane, one-word coloured status, 8-verb help bar.

- Digits are global session numbers shared with `sb <n>`, notifications and the menu bar.
- Unverified: where lokki-caisse e2e shards live (parent or child pipeline); whether master pipelines' jobs are already fetched.


## Keys — the whole set
Global: ↑↓/jk move · →/l into detail / expand · ←/h back / collapse · enter go there (Terminal tab of the session or owning agent; browser for items with no agent; in a pipeline detail, on a job: that job's page, with o/y too) · space next attention · tab switch tab (2 tabs: toggle) · / filter · ? "actions & keys" menu (every action for the selection incl. pin, archive, quiet, copy url, open, ci-failures cmd, retry cmd, merge cmd, snooze, GitLab writes; type to filter; each entry shows its shortcut if any; global keys listed at the bottom) · esc back / clear filter / close menu (no-op at top level) · q quit · 1-9 focus session n (sessions 10+ via the list or / filter).
GitLab detail (owner request 2026-11-27): on stage columns ←→ move between columns (→ expands a folded shard first, ← folds an open one first; ← from the first column = back to the list), ↑↓ walk a column and into the next block; the vertical tree keeps its keys. v opens the job's log pane (from the list: the failing job): f follow · / search · n/N next/prev · g/G top/bottom · PgUp/PgDn · ← / h / esc close it (first one closes the pane, the next esc leaves the detail). The pane also opens by itself once the cursor rests on a job (auto-show, owner request 2026-11-27: ~600 ms, no keys taken; v gives them, ← / esc hand them back, V toggles it for the session). v, not l (→) nor L (old "remove label" hint); enter keeps meaning "go there".
Item keys (footer, only when valid, ≤3): s copy the failure brief and jump to the owning agent's tab, flash "brief copied — paste" (first key when red; becomes a direct send only once a channel into the session is verified) · y copy url · o open.
Allow/deny/reply: only when the detail is focused (→) on a needs-you Wants block: a confirm line "a allow · d deny · r reply" — these keys exist only there; enter keeps meaning "go there"; bound to the displayed request id (refused if changed). Reply = one-line text, phase 3, CONDITIONAL on a verified channel to the interactive session.

## Attention & stability
- Attention queue computed from live data: needs-you (oldest first) → red pipelines of my MRs (newest) → unseen done → about-to-go-cold (idle/done with a handoff next step, ≤1 min from cache expiry) → red master (last). When space moves to another tab it switches tab and flashes the target kind ("→ red pipeline !8812"). Header shows "⎵ 3"; space on empty flashes "nothing waiting".
- Cursor follows identity. Visual re-sort frozen 3 s after a key / while a menu is open; "↻" in header when pending.
- Unseen "•": row state changed since the user last landed on it by a keypress, enter or → (space, digits and enter count as landing; only the initial cursor position and re-sort / identity-follow movement do not).
- Staleness: header shows watcher data age "gl 40s"; yellow >2× poll interval, red >5 min or auth failure; every GitLab glyph dims when stale.

## Layout
Header: ✋2 need you · ⎵3 │ master ✓✓✗✓✓ │ ●3 working ✓1 done │ reviews 2 │ gl 40s │ 5h 34% → ~16:40 · 7d 70% │ 10:21
  Drop order when narrow: clock → 7d → reviews → 5h projection ("→ ~16:40", then the 5h % itself) → working/done counts → gl age (becomes a lone red ! when stale). Never dropped: needs-you, ⎵, master.
Tab bar: [Agents]  GitLab
Body: left list (34 cols; 40% ≥160 cols) │ detail. <100 cols: list only, → opens detail full width, ← back.
Footer: ≤3 item keys · right-aligned "space next  ? actions  q quit".
State glyphs ✋(width-checked, fallback "?") ● ✓ ○ !; MR column ✗ ● ✓ ⇡. The phase emoji is shown in the list too, in a measured 2-column cell after the state glyph (padded, fallback "?" when wider; owner request 2026-11-27), so the list, the detail title and the state line agree.

### Agents tab
Row: "• 1 ✋ Reprise occasion        4m  ✗". Age column priority: ETA "⇡11:42" when shipping/on train > "❄" suffix when idle/done and cache cold (dim, but bright while the row is in the attention queue) or <1 min from cold > plain age.
Groups NEEDS YOU / WORKING / DONE / IDLE (idle collapsed when >3).
Detail fixed order: 1 state line (phase emoji; the title above it carries it too) · 2 Wants (needs-you) · 3 Last from agent (text only, tools "⚙ 6 tool calls", takes remaining height) · 4 MR strip 2 lines (stages, ETA/train, approvals, threads) · 5 compact meters line (ctx bar, cost, cache, ports) · 6 handoff next step (idle/done only).

### GitLab tab
List (by project since 2026-11-27, see below): each project's master line and MR pipelines (red → running → train → green), then collapsed groups "Reviews for me (2)" and "Todos (3)". Row "✗ !8812 Refund pm   e2e 3/8   14m".
Detail (→ to focus the tree):
- Train strip when on a train: master ◀ [!8790 ✓] [!8812 ● you] [!8820 ○] ETA 11:42
- Header: "● running 14m · ETA 11:42 (+4m vs usual)" — text, no bar; the "vs usual" part and ETA hidden with <5 history samples.
- Tree: stage headings, one job per row: status · name · duration · Δ vs median · "queued 6m" only when abnormal (>2× its median queue). Shards collapse to "e2e ●●●○○○○○ 3/8" (→ expands). Child pipeline jobs under "↳ child" when fetched; otherwise "↳ child: <status> (jobs not fetched)".
- Red: tree opens at the failing job with the triage block: failure_reason · verdict, precedence "also red on master — not yours" > "known flake" > "new failure" · failing JUnit cases (≤5) · last 30 trace lines. s briefs the owning agent; o opens the job for the full log.
- Stage columns (owner request 2026-11-27; a coworker's web pipeline viewer as the model) when the detail is ≥ 84 cols (3 columns of 26 + gaps + margins; ~150 terminal cols): one column per stage headed "build 8", one cell per job (status · name · duration), shards folded (→ expands under the cell), each child pipeline its own block under "↳ child", sideways scroll keeping the cursor's column (‹ ›). The tree stays for narrow panes. The cursor's job, its ancestors and descendants (needs/<pipeline id>.json: needs, else GitLab's previous-stage answer) stay bright, the rest of its pipeline dims (SGR 2); no needs cached → nothing dims, never guessed. No edge lines.
- Progress on running cells: ▰▱ 4-cell bar + % against the median of the job's own green runs (beyond.json jobHistory), elapsed only under 5 runs, amber "+3m" past the median.
- Log pane (v): bottom 40% of the detail, line numbers, SGR colours kept, last 1000 lines; read with fetchTraceFollow on open, then every 5 s only while the job runs or waits (self-throttled 4 s/job), in the background, latest wins (src/dash/logauto.ts: LogReader; a finished job is read once and cached, LRU 20 jobs; an answer for a job no longer shown is dropped). Auto-show (autoLogStep): in the detail (columns or tree) the pane opens on the job under the cursor after 600 ms of rest, without the keys, so scrolling through jobs fetches nothing; v / click give it the keys, ← / h / esc close it and it stays shut until the cursor leaves that job, V toggles auto-show off / on for the session; nothing auto-opens from the MR list and an auto pane closes when the cursor is back there. Why debounce rather than always-on: each job is a REST read of up to 128 KiB (a running job answers its whole log), and walking ↓ through 40 jobs would fire 40 of them; "following · 5s" / "fetched 12s ago". Mouse: click a cell selects it, click in the pane focuses it, wheel scrolls the pane under it.
- List grouped by project: heading, default-branch line, then the project's MRs (red → running → train → green; train cars tagged "train N"); reviews/todos groups below.
Reviews/todos rows: detail shows MR title, author, my role, age; enter opens browser.

## Cut (cumulative)
Command palette, m submenu, Inbox tab, Gantt/timeline mode, per-row queue bars, activity sparkline, events timeline, cost tab, deployments, A/D keys, digit-free tabs.
Un-cut 2026-11-27 (owner request): live log follow, the log pane (v key; it holds the last 1000 lines, not the whole log), progress bars (running job cells only), stage columns with dependency dimming.

## Build phases
1. Frame, header (incl. staleness, ⎵, drop order), Agents tab, keys, attention queue, stability rules, ? menu. Until the GitLab tab exists, space on a red MR pipeline lands on the owning agent's row (MR column ✗); red master is skipped.
2. First verify against one real pipeline: shard location, whether master jobs are fetched (if not, ship the verdict without "not yours", add it after). Then watcher: child-pipeline jobs, master jobs for the "also red on master" verdict, median durations; GitLab tab tree + triage.
3. Allow/deny from the Wants block via PermissionRequest hook; reply if a channel is verified.
