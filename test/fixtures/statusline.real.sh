#!/bin/bash
# Claude Code status line — layout 1 (two lines)
# L1: model · effort | dir | git branch/state | +added -removed
# L2: ctx bar % tokens | 5h quota | 7d quota
input=$(cat)

R=$'\033[0m'; DIM=$'\033[90m'; CY=$'\033[36m'; GR=$'\033[32m'; YE=$'\033[33m'
RE=$'\033[31m'; MA=$'\033[35m'; OR=$'\033[38;5;208m'; SEP=" ${DIM}│$R "

j() { echo "$input" | jq -r "$1" 2>/dev/null; }

model=$(j '.model.display_name // "Claude"')
cwd=$(j '.workspace.current_dir // .cwd // empty')
[ -z "$cwd" ] && cwd=$PWD
dir=$(basename "$cwd")

# --- effort: statusline JSON first, then settings.json default ---
effort=$(j '.effort.level // .effort_level // .effortLevel // empty')
[ -z "$effort" ] && effort=$(jq -r '.effortLevel // empty' "$HOME/.claude/settings.json" 2>/dev/null)
case "$effort" in
  low) ec=$DIM ;; medium) ec=$R ;; high) ec=$YE ;; xhigh) ec=$OR ;; max) ec=$RE ;; *) ec=$R ;;
esac

# --- helpers ---
bar() { # pct width
