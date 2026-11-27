# switchboard

A personal tool for working with several interactive Claude Code sessions in Terminal.app on macOS:
see which one needs you, jump to its tab, get alerts that do not pile up. Works for any repository.
Node 24 runs the TypeScript directly (type stripping, no build step, no dependencies). Plan and numbering: `PLAN.md`.

## Install

Do these in order. `sb install` ends by printing the **Setup checklist** (✓/✗ per step, with the exact action for each ✗), and `sb setup` prints it again whenever you want; steps 3 to 7 are the ones a script cannot do for you.

1. **Install the hooks.**
   ```sh
   cd ~/code/switchboard
   node bin/sb.ts doctor                       # what is missing
   node bin/sb.ts install --dry-run            # prints the plan (events, sync/async, env var, statusline); nothing is written
   node bin/sb.ts install                      # merges hooks into ~/.claude/settings.json (timestamped backup first), then prints the checklist
   alias sb='node ~/code/switchboard/bin/sb.ts'   # or symlink bin/sb.ts (it has a shebang) into your PATH
   ```
2. **`brew install terminal-notifier`** for alerts with click-to-focus, replace and remove (without it you get plain osascript banners).
3. **Allow notifications**: System Settings > Notifications > terminal-notifier > Allow Notifications. `sb doctor --notify-test` posts one real notification to prove it.
4. **Set the alert style to Alerts** (same pane): a needs-you alert then stays on screen until dismissed; Banners vanish after a few seconds.
5. **Grant Accessibility** to Terminal (System Settings > Privacy & Security > Accessibility), so `sb new`, search and restore open a tab instead of a window.
6. **Menu bar (optional)**: `brew install --cask swiftbar`, then `sb menubar install`. When SwiftBar has no plugin folder yet, it creates `~/.config/switchboard/swiftbar`, sets it as SwiftBar's plugin folder (the only SwiftBar preference we ever write, and only when unset), links the plugin and makes SwiftBar load it. `sb install` and `sb setup` offer to run it for you (y/N; `--yes` accepts; with no terminal they skip it). If you would rather set SwiftBar's folder by hand: menu bar icon > Preferences > Plugin Folder; the file dialog hides dot-folders, so press **⌘⇧G** and type the path (for example `~/.config/switchboard/swiftbar`).
7. **Statusline tee (optional)**, for cost, context and quota: `node bin/sb.ts install --statusline ~/.claude/statusline-command.sh`.

`install` is idempotent, keeps every existing key and hook (rtk, discovery-nudge, seam-gate, handoff-reminder...), writes
`settings.json.switchboard-backup-<timestamp>` next to the file, refuses to touch a settings file that is not valid JSON, and registers
hooks as `<absolute node> <absolute bin/sb.ts> hook <Event>` (exec form: nvm's PATH is not available to hooks). `sb uninstall` removes exactly
our handlers. `--settings <path>` targets another file (use it to rehearse on a copy). Disable everything at any time with `SWITCHBOARD_DISABLE=1`.

**Uninstall.** `sb uninstall` removes our hooks, the env var if we added it, and the statusline tee (found through what install recorded in `<state>/install.json`, or the settings' `statusLine.command`), with a backup of each file first, then prints what was removed and what was left. `sb uninstall --purge [--yes] [--dry-run]` additionally deletes SwiftBar's plugin-folder preference and the folder only if `sb menubar install` set or created them (recorded in `install.json`; a preference you set by hand is never touched), stops a running `sb watch` (only a pid whose command line is `bin/sb.ts watch`), clears notifications on screen, resets tab titles it set (and tints, when a clear helper exists), runs the `remove()` of every artifact registered in `src/install/artifacts.ts` (any `src/**` file that calls `registerArtifact` is loaded), and deletes the state and config directories, after printing the plan and asking y/N. The repo, node and terminal-notifier stay.

## Commands

| command | what it does |
| --- | --- |
| `sb list [--json] [--all]` | sessions, needs-you first; `--json` is the stable `Session` array (see `src/state/model.ts`) |
| `sb pick` | built-in picker: arrows, `1-9` jumps at once, type to filter, Enter focuses, Esc quits (no fzf) |
| `sb next` | oldest needs-you first, then unseen failures, then oldest unseen done; skips the tab you are in |
| `sb <n>` | row `n` of the list you last saw (numbers come from the last `list`/`pick` while it is under 15 min old, so a reordering cannot send you elsewhere) |
| `sb recent [n]` | sessions you focused, newest first; `n` jumps |
| `sb focus <id\|n>` | select the tab on the session's tty, raise its window, activate Terminal; what a notification click runs |
| `sb quiet on\|off\|toggle` | quiet mode: only needs-you alerts (`quietAllows` in config) |
| `sb watch [--idle-exit]` | the "cleared when seen" loop (below) |
| `sb install` / `sb uninstall [--purge]` | see Install. A real install (no `--settings`) also creates the `~/.local/bin/sb` launcher when absent (a 3-line sh wrapper with the "switchboard launcher" marker, pointing at the installed copy), and re-pins its node and the hooks' node to the one running; `--no-launcher` skips it |
| `sb self-update [--force] [--dry-run]` | run from the repo checkout: runs the test suite (red = refuses unless `--force`), then rsyncs the repo (without `.git`, `node_modules`, `test`) to the installed copy and prints what changed. Copy path: env `SWITCHBOARD_APP_DIR`, else config `install.appDir`, else `~/.local/share/switchboard/app`; launcher dir: `SWITCHBOARD_BIN_DIR` / `install.binDir` / `~/.local/bin`. `sb uninstall --purge` removes both (the launcher only when it carries the marker) |
| `sb setup [--yes] [--settings P] [--statusline P]` | the Setup checklist: terminal-notifier, notifications allowed, alert style, Accessibility, SwiftBar, menubar plugin, statusline tee; ✓/✗ with the exact action for each ✗ (same probes as `sb doctor`), and the y/N offer to link the menubar plugin |
| `sb doctor [--notify-test]` | warns when the node baked into the hooks or the launcher no longer exists (`sb install` re-pins it) and when Accessibility is not granted (`sb new`, search and restore then open a window, not a tab). Also: node, jq, terminal-notifier, notification permission (silent `terminal-notifier -diagnose`) and alert style, Terminal scripting permission, hooks, who owns the tab title, state dir |

## Dashboard, cost and menu bar

`sb` with no arguments (or `sb dash`) opens the live dashboard on the alternate screen: rows numbered like `sb list` (so `sb 2` agrees with what you see), refreshed every second, redrawn by diff.
Layout (the "cockpit"): a header, two tabs (**Agents** | **GitLab**), a list on the left and the selection's detail on the right (list 34 columns, 40% from 160; under 100 columns the list alone, **→** shows the detail full width), one footer line.
- Header: `✋2 need you · ⎵3 ↻ │ master ✓✓✗✓✓ │ ●3 working ✓1 done │ reviews 2 │ gl 40s │ 5h 34% → ~16:40 · 7d 70% │ 10:21`. `⎵` counts the attention queue, `↻` means the list order is frozen and the live order differs, `gl` is the watcher's data age (yellow past 2× its poll interval, red past 5 min or on an auth failure; GitLab glyphs dim meanwhile). When narrow, parts drop in this order: clock, 7d, reviews, 5h projection, 5h %, counts, gl age (a lone red `!` when stale); needs-you, `⎵` and master stay. The "notifications blocked" line sits under it when `notify-health.json` says so.
- Agents list: `• ▸ 1 ✋ 🧪 Reprise occasion   4m  ✗` — unseen dot (the row changed since you last landed on it with a key), number (same as `sb list`), glyph (`✋ ● ✓ ○ !`), the phase emoji in a 2-column cell (blank when phases are off), name (Claude Code's stale leading emoji stripped), age (`⇡11:42` train ETA, `4m❄` when the cache is cold or about to be), MR column: the most urgent MR the session owns and how many more (`✗!228+1`; red > needs action (conflicts, threads, changes requested) > running > train > merged > the rest; a row with no link keeps the bare `✗ ● ✓ ⇡`), then the **ship track** of that MR: four glyphs under `ci tr ma st` (ci · merge train · master · staging: `✓ ◐ ○ ✗ ⏸ ·`, `·` = not known yet), the first column to go when the list is narrow. Groups NEEDS YOU / FAILED / STUCK / WORKING / DONE / IDLE (IDLE folds past 3 rows), then **RELEASES (pinned)**: one line per pinned project with a release lane (`lokki-caisse   master ⏸ f0caaff3 12m  staging v1.107.0 · 6 waiting`, a chain in flight `→ staging ●●○○ ~4m`, a failed chain job `✗ deploy:staging failed`; beside the detail its short form `lokki-caisse ⏸ 12m · v1.107.0 · 6 waiting`); on it the detail shows the lane and `m` / Enter jump to it in the GitLab tab. From 60 list columns the row's detail text follows the name.
- Agents detail, in a fixed order: state line (with the phase emoji), **Wants** (needs-you: the request and the pending question), **Last from agent** (assistant text; tool calls collapse to `⚙ 6 tool calls`), MR strip (every CI line and the red log tail once the detail is focused with →), the **SHIP** block: every MR the session owns as two lines, `!228 title (created by this session 15:41)` then its way out `merged 16:02 ▸ train ✓ ▸ master f0caaff3 ✓ ▸ staging ⏸ approve:staging waiting` (an older merge waiting on the same gate: `staging ⏸ rides with f0caaff3`; a played gate: `staging ◐ deploying ~4m`; once on staging `▸ production …`; an open MR: `ci ◐ running ▸ train ○`; 3 MRs, 8 once focused). Staging and production come from the release lane only, no call of their own: a merge commit (or its MR) is on staging when the lane knows its NOT ON STAGING list and it is not in it; on production when production is the staging commit, or the production candidate covers staging and it is not in the candidate's list (anything else says `production ?`). A merged MR leaves the block a day after it was first seen on production (`<state>/gitlab/shipped.json`). Meters (context, cost, cache, dev-stack ports), handoff next step (idle / done).
- GitLab tab: the list is grouped by project — a heading, its default-branch line (master health, manual jobs waiting, deploys, warnings), then its MRs red → running → train → green (a merge-train car is tagged `train N`); a **pinned** project (`P`, below) stays listed with no open MR (`no open MR · default branch not read yet` until the watcher read it); a default branch blocked on a manual job (deploy approval) with everything before it green is healthy, `⏸` (`‖` where ⏸ is not one column), never red nor in the attention queue; lines tied to no project under OTHER; then Reviews for me and Todos, folded. An MR's detail: head (with the owning session and why: `agent: 6 CI specs · created by this session 15:41` / `pushed by this session` / `same branch` / `linked by you`), train strip, pipeline header, then its jobs — a vertical tree in a narrow pane, **stage columns** from a detail of 84 columns (about 150 terminal columns): a `build 8` heading per stage, one cell per job (status · name · duration; a running job shows `▰▰▱▱ 45%` against the median of its last green runs, its elapsed time alone under 5 runs, an amber `+3m` once past the median; once its log is loaded (the log pane's cache), a Playwright or vitest run's test count wins: `▰▰▱▱ 94/231`, `✘2` and red once something failed — Playwright's `Running 231 tests` gives the total and its numbered result lines the progress, the highest index seen since two workers print out of order, failures counted once per index; vitest's closing `Tests 12 failed | 220 passed (232)`), shards folded into one cell (`test:e2e ●●✗○ 2/4`, → expands), a child pipeline's columns under `↳ child`, sideways scroll with `‹` / `›` keeping the cursor's column in view. With the cursor on a job its ancestors and descendants (GitLab needs, cached once per pipeline) stay bright and the rest dims; while no needs are cached nothing dims. The detail is built from the watcher's caches only (`not fetched yet` otherwise).

Keys: **↑↓**/`j``k` move · **→**/`l` detail (or open a fold) · **←**/`h` back (or fold) · **Enter** go there (the session's Terminal tab; the browser for a GitLab line) · **Space** next attention (needs-you oldest first → red pipelines of your MRs → unseen done → about to go cold with a handoff next step → red master; it flashes the target when it switches tab, `nothing waiting` when empty) · **Tab** switch tab · `/` filter · `?` actions & keys · `,` settings · **Esc** back / clear the filter / close the menu · `q` (or Ctrl-C) quits · a **digit** focuses that session (10+ rows: a second digit within 0.7 s). `e` sets the selected session's phase (a picker with the phase emoji: type to filter, Enter sets it, `auto` gives control back; the same code as `sb phase`; also in the `?` menu as "set phase…"). `n` renames the selected session (also "rename…" in the `?` menu): a one-line prompt prefilled with the current name without its phase emoji; Enter stores it as a pending name on the session's hook record, the Terminal tab (when switchboard owns its title) and the dashboard show it at once, and the session's next prompt hands it to Claude Code (the only moment a hook can rename: `sessionTitle` on `UserPromptSubmit`, phase emoji in front) and clears it. A name set this way is marked user-chosen: auto-naming never overwrites it.

Mouse (SGR reporting, switched on with the alternate screen and always switched off on quit, Ctrl-C, SIGTERM and an uncaught error): click a row to select it, click the selected row to go to its tab, click a tab name to switch, click the detail to focus it, click a menu or picker entry to run it, wheel over the list to move the selection. With the mouse on, Terminal.app no longer selects text by dragging: hold **⌥ (Option)** while dragging to select and copy. The dashboard also titles its own Terminal tab "🎛 switchboard" (restored on exit) so the tab does not flicker between `node` and `osascript`. The list column is as wide as its titles need (34 to 56 columns, at most 40% of the screen); "Last from agent" renders the transcript's markdown (headings, bold, code, lists, quotes, fenced code, tables).
GitLab detail keys: on stage columns **←→** move between columns at the same row (→ expands a folded shard first, ← folds an open one first; ← from the first column goes back to the list) and **↑↓** walk a column into the block below (Esc too goes back). `v` opens the log of the job under the cursor (from the list: where the tree opens, the failing job) in a pane over the bottom 40% of the detail: line numbers, the log's own colours (SGR only, secrets redacted), the last 1000 lines. Wheel, ↑↓/`j``k`, PgUp/PgDn scroll; `g` / `G` top / bottom; `f` follows (pinned to the bottom); `/` searches the pane (`n` / `N` next / previous); `←` / `h` / Esc close it (before leaving the detail), `v` on the same job too. **Auto-show**: in the detail, once the cursor has rested ~600 ms on a job its log opens by itself (nothing is read while you scroll through jobs); the pane does not take the keys, so ↑↓←→ keep moving the job cursor, and `v` (or a click in the pane) gives it the keys for scroll / `f` / `/`; `←` / Esc hand them back by closing it (it stays shut until the cursor goes to another job). `V` turns auto-show off / on for the session (flash). From the MR list nothing opens by itself. It is read in the background: once on open, then every 5 s only while the job runs or waits (`following · 5s` / `fetched 12s ago`), never more than once per 4 s per job; a finished job is read once and kept in memory (the last 20 jobs), so going back to it costs nothing. A click on a job cell gives the keys back to the cursor. Read only: no retry, cancel, play or merge anywhere.

Item keys (the footer shows the valid ones, at most 3): `s` failure brief, `m` jump (`m MR !228` / `m 2 MRs` / `m agent 6`), `y` copy url, `o` open, `v` job log, `V` auto-show of it on / off (GitLab tab); also `C` (review comments) `c` `M` `z` `Z` `p` `P` `g` `R` `t`.
**`m` jumps to the other side of a link**: on a session (row or detail) to its MR in the GitLab tab — a picker when it owns several open ones, most urgent first (↑↓, a digit or Enter goes, Esc / `m` closes); on an MR row or one of its jobs to the owning session's row in the Agents tab. Each side points at the other, so `m` again comes back. A merged MR is not in the GitLab tab: `m` says so. **`P`** on an MR or default-branch line of the GitLab tab pins / unpins its project (`projects.<main checkout>.gitlab.pinned`, through the settings writer; a project with no local checkout known says so). Everything else (archive, show archived, quiet mode, retry command, draft, labels) is in the `?` menu, which lists every action for the selection with its key; type to filter, Enter runs. The list order stays frozen 3 s after a key and while the menu is open; the cursor follows the session, not the line.
**Settings screen** (`,`, or "settings…" in the `?` menu; `sb dash --once --settings` prints it): a full-width pane replacing the list and the detail, one line per curated config key — `autoName`, `dashboard.{grouping,tabTint,refreshMs,contextWarnTokens,contextRedTokens,coldCacheMinutes}`, `phases.{enabled,parkedHours}`, `gitlab.{todos,snoozeMinutes,writeActions}`, then a **Projects** section with one `pinned` line per GitLab project that has a local checkout (the config's `projects`, and the main checkouts of the live sessions) — with its current value, a `*` when it differs from the default, and what it does. ↑↓/`j` `k`/wheel move; Enter, Space or a click on the selected line changes it (a bool flips, an enum cycles, a number opens the one-line prompt and a refused value stays in the prompt with the reason); `r` resets the key to its default (removes it from the file); Esc goes back. `autoName` cycles `true` → `false` → `"haiku"` (one Haiku call per new session); turning `gitlab.writeActions` on asks y/N first, since it allows writes to GitLab. A change is written to `config.json` at once and atomically (temp file + rename), every other key and the file's indentation kept; a file that is not a JSON object is refused with the reason in the footer and never overwritten. The dashboard reloads the config after each write (`refreshMs` and `grouping` apply immediately). Quiet mode is not a config key (`runtime.json`): it stays in the `?` menu.
Pin and archive live in `<stateDir>/prefs.json` (`src/prefs.ts`; `sb pin`/`sb archive` share it); an archived session that needs you or failed still shows. `sb dash --once [--cols N] [--rows N] [--group project] [--settings] [--color [off]]` prints one frame (for scripts and screenshots; `--peek` is accepted and ignored, the detail always shows).
A cold cache follows the real cache lifetime (statusline `prompt_cache`, else the transcript's cache writes: a 1-hour cache is not cold after 5 minutes);
`"coldCacheUseTtl": false` gives the literal "idle over `coldCacheMinutes`" rule.

| command | what it does |
| --- | --- |
| `sb cost [--today\|--all] [--top N] [--json]` | estimated cost per session from the transcripts (sub-agent transcripts included), today and all time. **An estimate at list prices** (`src/cost/prices.ts` documents every rate and which are assumed), not a bill. The first run reads every transcript (~7 GB here, ~15 s); after that only appended bytes (`cost-cache.json`, `cost-ids.txt` in the state dir). A message copied into a resumed session is counted once |
| `sb report [--day YYYY-MM-DD] [--json]` | the day from `events.jsonl` and the cost: sessions, cost, time working, time waiting for you. A "working" stretch between two events counts at most `stuckMinutes` (Esc fires no Stop hook). Events only exist since `sb install`; older days show cost only |
| `sb menubar` | SwiftBar plugin output: title like `✋1 ●3` coloured by the most urgent state, one dropdown row per session that runs `node sb.ts focus <id>` (absolute paths, `terminal=false`), quota line, notification warning |
| `sb menubar install [--dir P] [--dry-run]` | writes `<stateDir>/swiftbar/switchboard.5s.sh` (absolute node and sb baked in) and symlinks it into SwiftBar's plugin folder, read with `defaults read com.ameba.SwiftBar PluginDirectory`. SwiftBar.app missing: prints `brew install --cask swiftbar` and stops. Folder unset: creates `~/.config/switchboard/swiftbar`, writes it with `defaults write com.ameba.SwiftBar PluginDirectory` and records both in `install.json`; a folder already set is never replaced or rewritten. Then `open -g swiftbar://refreshallplugins` (SwiftBar running) or `open -g -a SwiftBar`. `sb menubar uninstall` removes the link only if it is ours; `sb uninstall --purge` does too |
| `sb tint [status\|apply [--force]\|restore]` | Terminal.app tab background per state, **off by default**: `"dashboard": { "tabTint": true }` in config.json. The state colour is mixed (18%) into the tab's own background; the original is saved in `tint.json` and restored when the state stops needing a tint, when the toggle goes off, or by `sb tint restore`. Runs on every dashboard tick and after each notification run |

Quota: every statusline snapshot with `rate_limits` is appended to `<stateDir>/quota.jsonl` when it changes (read by the dashboard, the menu bar, cost and report, so history only grows while one of them runs; it needs `sb install --statusline`). The projection is a least-squares line over the current window's last hour (24 h for the 7-day window), shown only when 100% comes before `resets_at`.
Dashboard settings (all under `"dashboard"` in config.json): `refreshMs`, `contextWarnTokens` (250000), `contextRedTokens` (600000), `coldCacheMinutes` (5), `coldCacheUseTtl` (true), `tabTint` (false), `tintStrength` (0.18), `grouping` (`state`|`project`).

## How state is derived

Hooks (`sb hook <Event>`) are the primary signal; each writes `~/.local/state/switchboard/sessions/<session_id>.json` atomically and appends
`events.jsonl`. A pure state machine (`src/state/machine.ts`) maps events to **working / needs-you / done / idle / failed / ended**:

- `UserPromptSubmit` -> working. `PermissionRequest` -> needs-you (permission, with the command). `PreToolUse` on `AskUserQuestion` / `ExitPlanMode` -> needs-you (question / plan).
  `Notification` adds permission (late), elicitation and auth. `PostToolUse` of the *same tool* clears it (a parallel tool finishing does not).
- `Stop` -> done with `last_assistant_message`; `StopFailure` -> failed (rate_limit, authentication_failed...).
  Done with live subagents or non-monitor `background_tasks` shows as **working** with the worker count.
- done / failed are **unseen** until you look: `sb focus`, or the watcher sees that tab in front.

The **reconciler** (`src/reconcile.ts`, pure, takes a snapshot) merges the hook record with `~/.claude/sessions/<pid>.json` (undocumented),
`claude agents --json` (documented: `waitingFor`), pid liveness, transcript mtime and the tab-title glyph. **Esc fires no Stop hook**, so a "working" record is doubted:

| hook says | evidence | result |
| --- | --- | --- |
| working | process status `idle` newer than the record | idle, "interrupted" (`proc-idle`) |
| working | process status `waiting` | needs-you from `waitingFor` (`proc-waiting`) |
| working | tab glyph `✳`, hook quiet > 10 s, no process file | idle (`tab-idle`) |
| working | `idle_prompt` notification (Claude idle for 60 s) | idle (healed in the state machine) |
| needs-you | process `busy` again | working (`proc-busy`) |
| done / idle | process `busy` newer than the record | working (`proc-busy`) |
| any | pid dead | ended (`pid-dead`) |
| working | nothing running, no activity for `stuckMinutes` (45) | **stuck** |

Ageing (`fresh` / `aging` / `stale` after 5 / 30 min) applies to needs-you, done and failed. Sessions that started before the hooks were installed still appear, derived from the process file alone.

## Tab titles

`sb install` makes switchboard own the tab title: it adds `env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE="1"` to the settings file (other env keys are kept; `sb uninstall` removes the variable only if we added it) so Claude Code stops writing its own title, and registers the hooks that change the visible state as **synchronous**, because the docs say `terminalSequence` works only from a hook that is not async: `SessionStart` (title = session name), `UserPromptSubmit` (●), `PostToolUse` / `PostToolUseFailure` / `PermissionDenied` (needs-you → ● once a permission resolves), plus `PermissionRequest`, `Notification`, `Stop`, `StopFailure` and `PreToolUse` limited to the two interactive tools. Each returns `{"terminalSequence": "ESC]0;[marker ]<phase emoji> <name> BEL"}` (OSC 0). The phase emoji (next section) is in front of the name; a small non-emoji **marker** only shows when the state matters: **✋ needs you · ◐ working · • done and unseen · ✗ failed and unseen**, nothing when idle or seen.

`PostToolUse` fires on every tool call, so its path is the cheapest: from any state but needs-you it only refreshes the record's heartbeat and exits (no process lookup, no event log, no notification run). The price of owning the title: Claude also stops generating a session title (the background request is skipped), so an unnamed session shows its folder name until you `/rename` it.

`sb install --keep-claude-title` opts out: no env var, those hooks stay async, and Claude's own ◐/◑/✳ title wins between our ✋ and ✅ (the old behaviour). `--sync-all` makes every hook synchronous. Looking at a tab (`sb focus` or the watcher) drops our glyph (and writes `✳` only while Claude still owns the title).

**Tab title flicker.** Terminal.app can show the *foreground process* of a tab in its title ("claude ▸ node"). Every hook runs in the session tab's foreground process group, so while one runs the tab briefly reads `node` (the hook process itself; that cannot be avoided) and, for a hook that needs one, `ps` (the process lookup, only when the session's pid is unknown) or `git` (SessionStart's worktree name). Everything else a hook starts is fire-and-forget and `detached` (own session, no controlling terminal, `stdio` ignored, unreferenced): the notification run, the GitLab watcher, the forge refresh, the Haiku auto-name and summary, and every `osascript` and `pbcopy`/`open`, so `osascript`, `glab` or `sb` never become the tab's foreground process. To stop the flicker entirely: Terminal > Settings > Profiles > Tab, untick **Active process name** (and Profiles > Window > **Active process name**); the tab then shows only the title switchboard sets.

## Lifecycle phases

Each session has a phase, shown as an emoji at the start of its name (and of the tab title and the menu bar line; the dashboard shows it in the list, the detail title and the detail's state line). The dashboard keeps its own state column.

| Emoji | Phase | Detected from |
| --- | --- | --- |
| 🔍 | exploring | no source edit yet in this session; plan mode (`permission_mode: "plan"`); the `etude` skill (Skill tool call or a typed `/etude`) |
| 👷 🐛 🧹 | building | a source edit (Edit/Write/MultiEdit/NotebookEdit outside docs, `.claude/`, scratch); the emoji follows the branch prefix: `feat/` 👷 "Feat", `fix/` 🐛 "Fix", `chore/` 🧹 "Chore", `refactor/` 🧹 "Refactor" |
| 🧪 | harden | a Bash command matching `check:changed`, `pnpm mutate`, `test:e2e`, `vitest`; an Agent call whose description, type or prompt start mentions review |
| 🧾 | awaiting acceptance | a Write/Edit of `*/RECETTE*.md` |
| 📦 | shipping | the `ship-mr` skill; `git push`, `glab mr create`; an open MR whose pipeline runs |
| 🚨 | pipeline red | the forge says the MR pipeline failed |
| ⚔️ | conflicts | the forge says the MR has conflicts |
| ✅ | merged | the forge says the MR is merged: the row, the menu bar and one notification suggest `sb archive N`; nothing is ever archived or closed for you |
| 💤 | parked | display only: an idle session with no activity for `parkedHours` (default 8); merged keeps ✅ |

Precedence: ✅ > ⚔️ > 🚨 > 📦 > 🧾 > 🧪 > building > 🔍. Forge state outranks everything; below it the latest tool signal is sticky (🧪, 🧾, 📦 stay until a later signal) and a source edit clears it, which is how 🧪 returns to 👷. Forge states come from the cache that `sb forge-refresh` fills (stale-while-revalidate: a hook never waits for glab). The PostToolUse hook only matches precompiled regexes and reads files under `.git`: it spawns nothing.

The real session name is rewritten on `UserPromptSubmit` (hooks can only set `sessionTitle` there and at SessionStart), and only when its leading emoji differs from the phase's: the leading emoji (any configured one, or any single emoji followed by a space, ZWJ and variation-selector emoji included) is replaced, the rest is kept verbatim; a name without one gets the phase emoji in front. If you `/rename` with a different emoji it is respected until the next phase transition. `sb phase <n> <emoji|exploring|building|harden|accept|shipping|red|conflicts|merged|parked|auto>` forces a phase by hand, held until the automatic phase changes.

Config (`phases` in config.json, or per project under `projects.<root>.phases`): `enabled`, `emoji`, `branchTypes`, `hardenCommands` / `shipCommands` / `reviewAgent` (regex sources), `skills`, `ignoreEditPaths`, `parkedHours`. No hook change: the existing `PostToolUse` and `UserPromptSubmit` handlers carry it.

## Notifications

`sb notify` is spawned detached by a hook whenever the visible state changes, waits `settleSeconds` (1.5), re-reads the record and acts only if it is still the current transition.

- **One per session**: `terminal-notifier -group <session_id>` replaces the previous one; removed (`-remove`) when the state stops applying or the tab comes to the front. Suppressed when that tab is in front. Click runs `sb focus <id>` (`-execute`).
- **Permission health**: each post records `<state>/notify-health.json` (`{ok, backend, reason, checkedAt}`): exit 3 (blocked by macOS) writes `ok:false`, a later success writes `ok:true`; `sb doctor` refreshes it from `-diagnose`. While `ok` is false `sb list` ends with `⚠ notifications blocked — System Settings › Notifications › terminal-notifier (sb doctor)`; `sb doctor` says how to fix it and recommends the **Alerts** style for persistent needs-you alerts.
- **Fallback** without terminal-notifier (or when it exits non-zero, e.g. notifications switched off for it: `sb doctor --notify-test`): `osascript display notification`. No click, replace or remove.
- **Sounds** (`afplay`, async, distinct): done Glass, needs-you Sosumi, failed Basso; `null` silences one.
- **Persistent needs-you** (`notifications.persistentNeedsYou`): with terminal-notifier persistence is the Alerts style you pick for it in System Settings (the tool cannot set it); without it, a modal `display alert` with a Focus button stays until acted on and is dismissed when you look at the tab.
- **Quiet mode**: `sb quiet on`; state lives in `runtime.json`, not your config.

**Who clears an alert when you look at the tab?** A notification posting starts a detached `sb watch --idle-exit` (pid in `watch.pid`, one at a time) that polls the frontmost tab every 1.5 s and exits after 2 minutes with nothing on screen.
Every `sb list/pick/next/focus` also runs the same sweep once. Run `sb watch` yourself (or a LaunchAgent) if you want it always on. The sweep marks the session seen, removes the alert, restores the title.

## Config

`~/.config/switchboard/config.json` (optional, deep-merged over defaults in `src/config.ts`; the common keys can be changed from the dashboard's settings screen, `,`): `stuckMinutes`, `ageing`, `glyphGraceSeconds`, `notifications.{enabled,backend,persistentNeedsYou,sounds,settleSeconds}`, `quietAllows`.
Env: `SWITCHBOARD_STATE_DIR`, `SWITCHBOARD_CONFIG_DIR`, `SWITCHBOARD_CLAUDE_DIR` (tests use temp dirs), `SWITCHBOARD_DISABLE=1`, `SWITCHBOARD_NO_SPAWN=1`.

## Project integrations and history

Per-project knowledge lives in `~/.config/switchboard/config.json` under `projects`, keyed by the repo's **main checkout** (linked worktrees match through it). `config.example.json` is the lokki-caisse entry; the lokki ports are read from the env files its worktree script writes (api `apps/caisse-api/.env` PORT, till `apps/caisse-desktop/.env*` DEV_SERVER_PORT, console `apps/admin-web/.env.local` PORT).

| command | what it does |
| --- | --- |
| `sb info <n> [--wait] [--json]` | repo root, branch, worktree; dev-stack ports with running / started by (this session, another, unknown); MR/PR; HANDOFF next step and age; collisions; actions |
| `sb open <n> [action]` | `editor` (config, else agy / agy-ide, else code), `mr`, `copy` (cwd to pbcopy), `scratchpad`, `reveal` (Finder); no action lists them. argv only, no shell |
| `sb search <text> [--since 7d] [--limit n] [--list]` | streams every `~/.claude/projects/**/*.jsonl` (user and assistant text only); in a terminal Enter resumes the session in a new Terminal window |
| `sb restore [--since yesterday] [--yes] [--all]` | sessions seen in `events.jsonl` that are not live now; asks before reopening each with `claude --resume <id>` in its cwd |
| `sb pin\|unpin\|archive\|unarchive <n\|id>` | marks in `prefs.json` (the dashboard reads the same file) |
| `sb new <feature> [--project P] [--dry-run] [--no-open]` | the project's `worktree.command` (`{name}`, `{base}`, `{root}` substituted), else plain `git worktree add -b feat/<slug> .claude/worktrees/<slug>`; then a window running `claude -n <feature>` |

- **Dev stack**: running = a port is listening (`lsof -nP -iTCP -sTCP:LISTEN`, read-only). Started by this session = the listener's ancestor chain contains the session's claude pid. A session whose cwd is not the worktree it started a stack in (cwd = main checkout) is judged by its cwd's ports.
- **MR/PR**: `glab mr view <branch> -F json` (gitlab remotes) or `gh pr view` (github), called only from a detached `sb forge-refresh`. The answer is cached 60 s in `<state>/forge/`; stale data is served while the refresh runs. An auth failure is cached for `forge.authBackoffMinutes` (10) and shows as unavailable: log in yourself, nothing retries meanwhile. The GitLab watcher classifies a failure as auth (`gl auth!`, held for `authBackoffMinutes`, never probed again) only from an HTTP 401 or a parsed GraphQL `errors[]` message that says unauthorized, invalid token or authentication; a 200 answer whose body does not parse (an HTML page mentioning a token, say) is an ordinary error with the normal retry backoff.

### GitLab: session rows, alerts and briefs (lot 2)

The watcher (`sb watch`, started by `sb dash` and by a `git push` / `glab mr create` seen in a session) polls GitLab read-only and writes `<state>/gitlab/`. Each session row, the menu bar and `sb list` / `sb ls` then show its merge request (matched by origin project + branch):

- running: `!219 ▶ test 9/12 · test:e2e 7/9 · ~8m left` (ETA = median of the last green MR pipelines, else the target branch's), `runner wait 3m` when jobs sit pending, `child d/n` for downstream pipelines; `⏳ pushed 12s ago, waiting for pipeline` right after a push; `⚠ HEAD … is not the MR head` / `pipeline on …` (detached pipelines only: merged-result and train pipelines run a merge commit).
- red: `!219 ✗ test:e2e 4/6 · fix · also on !217`. The first failed job posts one alert (same quiet/settle/backend rules as session alerts; a click focuses the owning tab). The detail lists the failing tests (saved before any retry), known-flake and target-branch history marks, the verdict and the failing section of the log.
- the verdict comes from the project's `gitlab.ciFailures.command` (run read-only in the main checkout, in the background) or, without one, from `failure_reason` (runner_system_failure, stuck_or_timeout_failure, api_failure: infra; script_failure: fix).
- MR: one blocker phrase from `detailedMergeStatus`, approvals, unresolved threads, `conflicts` only on a real conflict, `behind master` (never a rebase hint), the MR's last pipelines in the detail.
- phases: a red pipeline shows 🚨, conflicts ⚔️, the next pipeline 📦 (through the usual phase rules; the session name changes only on the next prompt).

GitLab tab: its lines that have an item behind them (master health, manual jobs waiting, todos, stale MRs; the deploys, token and snoozed lines are not selectable) show their details from the watcher's caches only (an MR: stages, failing jobs and tests, blocker, approvals, threads, train; a master pipeline: jobs by stage and manual jobs waiting; a todo: action, author, MR title, body excerpt; anything not cached yet says `not fetched yet`). **Enter**/**o** opens its url, **y** copies it; the session-only keys refuse with a short flash; digits still focus a session.

On a row with a merge request: **s** copies a failure brief and focuses the session's tab, **C** copies the unresolved review comments (fenced and labelled as data, control characters stripped) and focuses the tab, **c** copies the classifier command; the `?` menu's retry entry copies `glab ci retry <job>` only when the verdict allows a retry (or the coverage job to rerun after a shard retry turned green). Nothing is typed into a tab or run: you paste.

`gitlab.todos` (`"own"` default, `"all"`, `"off"`) picks which GitLab todos the section and the todo alerts show: `own` keeps only todos on merge requests you wrote (none while your username is not yet known), so a bot mention on a colleague's MR stays out. The raw todo cache is unchanged.

Per project (`projects.<main checkout>.gitlab`): `ciFailures.command` (`{pipeline}` and `{job}` filled in), `knownFlakes` (JSON path, `{ flakes: [{ spec, case, deadline }] }`), `coverageJob` (`{base}:coverage`), `pinned` (true: listed in the GitLab tab with 0 open MRs, its default branch read first among configured projects, same 4-reads-per-poll budget; a pin also makes the project "configured", so its deploys and job history are read too). See config.example.json. To pin lokki-caisse and LokkiApp, press `P` on their lines (or `,` → Projects), or write:

```json
"projects": {
  "~/delivery/lokki/lokki-caisse": { "gitlab": { "pinned": true } },
  "~/delivery/lokki/LokkiApp": { "gitlab": { "pinned": true } }
}
```

**Link ledger** (`<state>/links.jsonl`, append-only): which session owns which MR, from evidence only. The PostToolUse hook reads the output of a Bash call (`tool_response.stdout` / `stderr`; Code Mode's inner `$` calls and sub-agents' calls arrive as Bash under the parent's `session_id`) and records `created` for `glab mr create` (its url line), glab's `Creating merge request for … in <project>` header followed by that project's MR url (lokki-caisse's ship-mr `create-mr.mjs`), `git push -o merge_request.create`, or Claude Code's own `gitOperation.pr` `created`; `pushed` for GitLab's `remote: View merge request for <branch>:` + url lines of a `git push` (`To create a merge request…` is no MR yet). Nothing else links: no `glab mr view`, no grep or log that prints those lines, no transcript mention. The dashboard records `branch` the first time a session's checkout sits on an MR's branch that nobody owns; the `?` menu's **link an MR…** / **unlink an MR…** (`!231` or `group/project!231`) record `manual`, which wins over everything (an unlink also stops the branch match). One owner per MR: manual > created > pushed > branch; a session owns any number, and a link outlives the merge and the branch.

**Release lane** (lots 2–4, read-only; the owner chose to keep the "never play" rule: option A). The detail of a pinned project's default-branch line in the GitLab tab, for the projects with a release profile (`src/gitlab/release-profile.ts`: lokki-caisse and LokkiApp):
- positions: `master ⏸ f0caaff3 #1381 · 12m ago`, `staging ✓ d06534a8 v1.107.0 · 31m ago · 6 behind master`, `production ✓ v1.107.0 · 6h ago` (lokki-caisse reads the gitops values files, LokkiApp its deployments; an age comes from the deployment, else the deploy job of a pipeline read that delivered it);
- **NOT ON STAGING (n)**: `sha · title · !MR · owning session` (link ledger), 10 lines then `… n more`; then the gate that ships it (`⏸ approve:staging on master #1381 · waiting`; LokkiApp's staging deploys by itself, no gate);
- **NOT ON PRODUCTION (n)** for the production candidate (lokki-caisse: the newest release tag above production, gated by `approve:production` on its tag pipeline; LokkiApp: what staging has beyond the prod tag, gated by the manual `release` job on master);
- **RELEASE IN FLIGHT** once a gate was played (by anyone): the chain as one block, `● build:macos:staging ▰▰▰▱ 2m / ~3m`, `○ deploy:staging waiting ~40s`, ETA from the medians of the jobs' green runs; a failed job shows its verdict (`fix (script_failure): do not retry`), turns the project's default-branch line red and enters the attention queue (`lokki-caisse release: deploy:staging failed`).
Keys in the lane (→ to walk it): **Enter** / `o` on a commit opens its MR (else the commit), on a gate or a chain job the job page; `y` on a gate **copies** `glab api -X POST projects/<project>/jobs/<id>/play` (nothing runs it: paste it yourself), elsewhere the line's url; `m` on a commit whose MR a session owns jumps to that session; `v` reads a chain job's log (auto-show too). `sb dash --once --tab gitlab --select master:<group/project>` prints it.
Reads: the watcher's release step runs after lot 3, for pinned projects only, inside its own budget of **10 GETs per tick, 7 per project** (the project whose lane is oldest first): the default-branch pipeline's jobs (when the pipeline or its status changed, every minute while it runs), the newest tag pipeline (`pipelines?scope=tags&per_page=1`) and its jobs, then `refreshReleaseLane` (lokki-caisse 4: two gitops files, commits, tags; LokkiApp 3: two deployments, commits; plus MR lookups for commits whose message names none, 6 at most, kept). Idle: every 5 minutes (≈5 reads for lokki-caisse, 4 for LokkiApp). A chain in flight: every minute, and the default branch's pipeline list is read here too (≈7–8 reads a minute per project); the watcher keeps its active cadence and stays up meanwhile (`busy` in `<state>/gitlab/release.json`, 30 minutes at most for a lane still filling). A first warm-up takes 2–3 ticks. Events: `release-deployed` when every deploy job of a gated chain turned green (lokki-caisse staging, both productions; LokkiApp's ungated staging deploys on every merge and makes no banner) and `release-job-failed` once per failed chain job — a banner through the lot 3 alert path (quiet hours, quiet mode; `release:<project>` snooze key): "lokki-caisse v1.108.0 deployed to staging" (the tag on the commit when there is one, else `master <sha>`), "LokkiApp v1.237.0 in production", "lokki-caisse deploy:production failed". Nothing is announced on the first read of a project nor for what finished more than 30 minutes before it was seen.

- **Handoff**: `.claude/HANDOFF.md` (config `handoff.path`) in the session cwd or worktree root; the first three lines under `## Next step`; stale after `handoff.staleHours` (12).
- **Collision**: two live sessions on the same checkout and branch, or tracked uncommitted changes to the same relative path in two checkouts.
- **Summaries** (`"summaries": true`, off by default): after a turn longer than `summaryMinTurnSeconds` (60) the detached notify run starts `sb summarize`, which runs `claude -p --model haiku --no-session-persistence --settings '{"disableAllHooks":true}' --tools ""` with `SWITCHBOARD_DISABLE=1`, working in `<state>/summarizer` (gather.ts hides its transient session file). The line is stored on the hook record (`summary`, valid while it still describes `lastMessage`).
- **Auto-naming**: `src/autoname.ts` builds the documented SessionStart `hookSpecificOutput.sessionTitle` (worktree name, else branch; never over an existing title or nameSource user). It takes effect once SessionStart is registered synchronously and the hook merges it (see the report). Config `autoName` is `true` (default: branch or worktree), `false`, or `"haiku"`.
- **Haiku auto-name** (`"autoName": "haiku"`, off unless set; **one Haiku call per new session**): on the session's first `UserPromptSubmit`, when its name is unset or is the one SessionStart gave from the branch (never one set with `/rename` or in the dashboard), the hook records the attempt (`haikuTriedAt`: one call per session, ever) and starts a detached `sb autoname <id>` without waiting for it. That runs the same headless call as the summaries (`claude -p --model haiku --no-session-persistence --settings '{"disableAllHooks":true}' --tools ""`, `SWITCHBOARD_DISABLE=1`) with the first prompt (clipped to 1500 characters) and the branch name, and asks for 2 to 4 words in Title Case, at most 32 characters. The answer is sanitised (one line, no emoji, no quotes or punctuation at the ends; an empty, multi-line or longer answer is dropped, never truncated) and stored as a pending name like the dashboard's rename but marked automatic: the tab and the dashboard show it at once and Claude Code gets it at the next prompt. Nothing is spawned under `node --test`, with `SWITCHBOARD_DISABLE=1` or `SWITCHBOARD_NO_SPAWN=1`.
- **New window, not tab**: Terminal's `do script ... in window` reuses the tab and a real new tab needs Accessibility keystrokes, so every reopen is a new window (own tty, so `sb focus` works on it).

## Answer from the dashboard (channel, opt-in)

A session started with switchboard's channel can be answered from `sb dash` without going to its tab. The channel is `sb channel`, a small MCP server Claude Code starts for that session ([Claude Code channels](https://code.claude.com/docs/en/channels-reference.md)).

- **Allow / deny a tool prompt.** When the session asks to run a tool, Claude Code relays the prompt to the channel. Its Wants block shows `⌁ Bash: <description>` and the arguments. Press → to focus the detail, then `a` allows or `d` denies *that* prompt: the answer carries the prompt's id, and the channel refuses it if a different prompt is waiting by then. The terminal dialog stays open and the first answer wins, so you can still answer in the tab. `enter` still means "go there".
- **Reply.** `r` (detail focused, session needs you) opens a one-line input. Its text reaches the session as a message from you.
- **Briefs.** `s` on a red MR sends the failure brief straight into the owning session when that session has a channel (flash "brief sent"). Otherwise it copies the brief and jumps to the tab, as before.
- A session with a live channel shows `⌁` before its title and `⌁ channel` on its state line. Sessions without one behave exactly as before. Nothing is ever answered automatically.

Opt in:

1. `sb self-update`: the channel runs the installed copy.
2. `sb channel install` prints the user-scope MCP entry (absolute node path + `~/.local/share/switchboard/app/bin/sb.ts channel`) and the fish alias `alias claude 'claude --dangerously-load-development-channels server:switchboard'`. `sb channel install --apply` registers the entry with `claude mcp add-json --scope user` and appends the alias to `~/.config/fish/config.fish`.
3. Start sessions with the alias. Each start shows Claude Code's development-channel warning, which you confirm.

How it works: the server finds its session through its parent `claude` process (`~/.claude/sessions/<pid>.json`, the same file the hooks use). It writes `~/.local/state/switchboard/channels/<pid>.json` (the session and the waiting prompt) and listens on `<pid>.sock` beside it. The socket is mode 0600 in a 0700 directory. Both files are removed when the session ends. A prompt is dropped from the dashboard once the session stops needing you, for example when it was answered in the terminal.

Caveats:
- Channels are a Claude Code **research preview**: the flag and the protocol may change. Custom channels load only with `--dangerously-load-development-channels`, never in `-p` mode.
- Channels need claude.ai or Console authentication. On a Team or Enterprise plan an admin must enable them (`channelsEnabled`). Without that, the server connects but no prompt or message arrives.
- Only sessions started with the flag have a channel.
- Relay covers tool approvals only. Plan approval, questions, trust and MCP consent dialogs stay in the terminal.
- In auto mode the classifier answers, so no prompt reaches the channel.
- Claude Code's v2 MCP runtime does not register a channel on protocol revision 2026-07-28. The server answers an older revision. If the channel still does not register, start Claude Code with `MCP_PROTOCOL_NEGOTIATION=legacy`.

## Tests

`node --test "test/**/*.test.ts"`. State machine, reconciler self-healing, installer merge (fixtures are the real shape of `~/.claude/settings.json` and the statusline script), title and notification decisions, picker logic, hook entry point as a child process.

## Known limits

- Terminal.app only (the adapter interface in `src/terminal/adapter.ts` is the seam for iTerm2/Ghostty). Needs Automation permission for Terminal. Two tabs sharing a tty cannot happen; a session in tmux has no tab of its own.
- Terminal.app lists a phantom window with `missing value`; every window is read inside a `try`.
- `~/.claude/sessions/*.json` is undocumented: every read is defensive and the hooks stay correct without it.
- The hook state is only as good as the hooks: a session started before `install` has no hook record until its next event; a missed `SessionEnd` is healed by pid liveness.
- "Stuck" is a hint: a 50-minute silent Bash command with no background task looks stuck.
- Sessions that are not in a Terminal.app tab (other terminals, background sessions) are listed but cannot be focused.
- Whether Claude's own title write lands after ours at the end of a turn was not observable without installing the hooks into a live session (see Tab titles).
