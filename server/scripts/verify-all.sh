#!/usr/bin/env bash
# B p0-core verify-all: records actual git HEAD/status/timestamps (never hardcoded),
# then runs typecheck + full isolated PostgreSQL test suite (SQL verify + API tests).
# Usage: server/scripts/verify-all.sh [log_file]
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
REPO_DIR="$(cd "$SERVER_DIR/.." && pwd)"
P0_DATA_DIR="$(cd "$REPO_DIR/../p0-data" 2>/dev/null && pwd || true)"

LOG_FILE="${1:-${AI_STUDIO_VERIFY_ALL_LOG:-}}"
if [ -n "$LOG_FILE" ]; then
  mkdir -p "$(dirname "$LOG_FILE")"
  exec > >(tee "$LOG_FILE") 2>&1
fi

stamp() { date -u +%Y-%m-%dT%H:%M:%SZ; }
say() { printf '[verify-all] %s\n' "$*"; }

say "start_utc=$(stamp)"
say "script=$0"
say "repo=$REPO_DIR"
say "log_file=${LOG_FILE:-<stdout>}"
say "node=$(command -v node) $(node --version)"
say "npm=$(command -v npm) $(npm --version)"
say "psql=$(command -v psql || true) $(psql --version 2>/dev/null || true)"
say "p0_core_head=$(git -C "$REPO_DIR" rev-parse HEAD)"
say "p0_core_branch=$(git -C "$REPO_DIR" rev-parse --abbrev-ref HEAD)"
p0_core_status_begin="$(git -C "$REPO_DIR" status --porcelain)"
say "p0_core_status_porcelain_begin_lines=$(printf '%s' "$p0_core_status_begin" | wc -l | tr -d ' ')"
say "p0_core_status_porcelain_begin<<EOF"
printf '%s\n' "$p0_core_status_begin"
say "EOF"
if [ -n "$P0_DATA_DIR" ] && [ -e "$P0_DATA_DIR/.git" ]; then
  say "p0_data_head=$(git -C "$P0_DATA_DIR" rev-parse HEAD)"
  p0_data_status_begin="$(git -C "$P0_DATA_DIR" status --porcelain)"
  say "p0_data_status_porcelain_begin<<EOF"
  printf '%s\n' "$p0_data_status_begin"
  say "EOF"
else
  say "p0_data_head=<not found>"
fi

overall=0
say "typecheck_start_utc=$(stamp)"
( cd "$SERVER_DIR" && npm run typecheck )
typecheck_exit=$?
say "typecheck_exit=$typecheck_exit"
if [ "$typecheck_exit" -ne 0 ]; then overall=1; fi

say "test_start_utc=$(stamp)"
( cd "$SERVER_DIR" && npm test )
test_exit=$?
say "test_exit=$test_exit"
if [ "$test_exit" -ne 0 ]; then overall=1; fi

say "p0_core_head_end=$(git -C "$REPO_DIR" rev-parse HEAD)"
p0_core_status_end="$(git -C "$REPO_DIR" status --porcelain)"
say "p0_core_status_porcelain_end_lines=$(printf '%s' "$p0_core_status_end" | wc -l | tr -d ' ')"
say "p0_core_status_porcelain_end<<EOF"
printf '%s\n' "$p0_core_status_end"
say "EOF"
if [ -n "$P0_DATA_DIR" ] && [ -e "$P0_DATA_DIR/.git" ]; then
  say "p0_data_head_end=$(git -C "$P0_DATA_DIR" rev-parse HEAD)"
  p0_data_status_end="$(git -C "$P0_DATA_DIR" status --porcelain)"
  say "p0_data_status_porcelain_end<<EOF"
  printf '%s\n' "$p0_data_status_end"
  say "EOF"
fi
say "timestamp_end_utc=$(stamp)"
say "overall_exit=$overall"
say "log_file=${LOG_FILE:-<stdout>}"
exit "$overall"
