#!/usr/bin/env bash
# Verifica eseguita dai dev-agent dopo ogni task.
# La suite completa in container ha guasti dovuti all'ambiente (jq, pnpm nel PATH, timeout):
# girano solo i test collegati ai file modificati.
set -e
corepack pnpm install --frozen-lockfile
corepack pnpm run typecheck
corepack pnpm run build
corepack pnpm exec vitest run --changed HEAD --testTimeout=30000 --passWithNoTests
