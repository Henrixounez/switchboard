# switchboard — plan

## Scope
A personal, project-agnostic tool for working with several interactive Claude Code CLI sessions at once on macOS:
see each session's state, jump to its Terminal.app tab, get alerts that don't pile up, and watch cost, context and quota.
Works for any repository; project-specific knowledge (lokki-caisse dev stacks, GitLab MRs) comes from per-project config.

Why not agent view: background sessions cannot run in Code Mode yet, so agent view and Code Mode exclude each other.
`claude agents --json` still lists interactive sessions and is one of our inputs.

## Ground truth checked on this machine (2026-11-26)
- Terminal.app AppleScript returns `tty` and `custom title` per tab; `ps -o tty -p <pid>` gives the session's tty → exact-tab focus works.
- `~/.claude/sessions/<pid>.json` (undocumented): pid, sessionId, cwd, name, nameSource, status busy|waiting|idle, statusUpdatedAt.
- `claude agents --json [--all]` (documented): pid, cwd, kind, status, sessionId, name, waitingFor.
- Claude Code writes its own tab title: `◐/◑` working, `✳` idle.
- Node 24.21 (nvm), jq present. Not installed: fzf, terminal-notifier, SwiftBar, Raycast.

## Architecture
- Node 24, ESM TypeScript run directly (type stripping, no build step). Few dependencies. `node --test` for tests.
- One CLI, `sb`, with subcommands. Hooks call `sb hook <event>`, registered `async: true`, always exit 0, no-op when `SWITCHBOARD_DISABLE=1`.
- State: `~/.local/state/switchboard/`
  - `sessions/<session_id>.json` — written atomically (temp + rename) by hooks.
  - `statusline/<session_id>.json` — the statusline stdin JSON, teed by one line added to the user's statusline script.
  - `events.jsonl` — append-only event log (feeds the daily report and state timing).
- Reconciler (pure function, unit-tested): hook state + `~/.claude/sessions/<pid>.json` + `claude agents --json` + pid liveness + transcript mtime + tab-title glyph → one Session view.
- Adapters with an interface, so other terminals / forges can come later: `terminal/terminal-app`, `forge/gitlab` (glab), `forge/github` (gh).
- Config: `~/.config/switchboard/config.json` — global settings + per-project entries (match by repo root): handoff path, dev-stack port source, forge, worktree-creation command.

## Session states
working · needs-you (permission | question | plan approval | elicitation, with reason) · done · idle · stuck · failed (rate_limit, auth, …) · ended.
"done" with live workers/background tasks shows as working (workers N).

## Features (owner's picks, numbered as in the menu of 2026-11-26)
A. State: 1 four states, 2 waiting reason, 3 self-healing, 4 stuck flag, 5 time-in-state + ageing, 6 workers counted, 7 last message, 8 Haiku one-line summary (debounced, only on turn end, off by default if costly).
B. Navigation: 9 `sb pick` picker (built-in, no fzf needed), 10 `sb next` (oldest needs-you first), 12 `sb 2` jump by number, 13 recent-session history.
C. Alerts: 14 one notification per session, replaced and cleared when seen, 15 silent if that tab is frontmost, 16 click → focus tab, 17 sounds per event, 18 persistent alert for needs-you, 20 quiet mode.
D. Tabs: 21 state glyph in tab title, 22 tab background tint, 23 auto-naming, 24 `sb new <feature>` (project's worktree command + `claude -n` + colour + new tab).
E. Dashboard: 25 live full-screen dashboard, 26 peek panel, 28 grouping, 29 SwiftBar menu-bar item.
F. Cost: 32 context warning (seam ~250k, red ~600k), 33 cold-cache warning, 34 cost per session + leaderboard, 35 quota projection, 36 daily report.
G. Project: 37 worktree + dev-stack ports + who started it, 38 MR/PR status, 39 HANDOFF "Next step" + age, 40 same-tree collision warning, 41 quick actions.
H. History: 42 transcript search + resume, 43 restore yesterday's tabs, 44 pin / archive.
I. Robustness: 45 safe hooks, 46 `sb install` / `sb doctor` (merges settings.json with a backup), 47 unit tests on the state machine.

## Later (saved, not in scope)
- 27 answer from the dashboard (allow/deny via PermissionRequest hook, reply via messaging).
- 30 always-on-top floating panel.
- 19 phone push when away (see README once decided: Claude app push vs ntfy/Pushover vs iMessage-to-self, gated on macOS idle time).

## Dashboard sketch
```
 switchboard   ✋ 2 need you · ● 2 working · ✅ 1 done      5h 34% → limit ~16:40 · 7d 78%      14:32
 NEEDS YOU
 1 ✋ Reprise occasion        permission: Bash pnpm tool db-reset      4m   reprise-occasion   19% ctx  $4.10   !8812 ●
 2 ✋ Refund payment method   question: owner-only or not?             1m   correction-moyen…  23% ctx  $11.20
 WORKING
 3 ● Multi-agent screen      writing PLAN.md · 2 workers             12m   lokki-caisse        9% ctx  $1.30
 DONE
 4 ✅ Dev TUI                 "M1-B built, specs green"   ❄ cold 9m   2h   dev-tui             41% ctx  $22.70  !8790 ✓
 ─ peek: Reprise occasion ─────────────────────────────────────────────────────────────────────────────
  Claude wants to run: pnpm tool db-reset   (worktree reprise-occasion, API :3335, till :1422 — started by this session)
 enter jump · space peek · g group · p pin · a archive · o open… · / search · q quiet · ? help
```

## Build order
1. Core: state model, reconciler, hooks, installer/doctor, Terminal.app adapter, pick/next/focus, tab titles, notifications, tests.
2. In parallel after 1: (a) dashboard, peek, grouping, cost/context/quota, menu bar; (b) project integrations, report, search, restore, pin/archive, `sb new`, summaries.
