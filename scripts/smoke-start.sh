#!/usr/bin/env bash
# Smoke test for the compiled build (#355): start `node dist/main.js` and
# check it gets past module loading and config validation.
#
# Passes when the app reports "Application is running", or when the only
# failure is reaching the database (no database is provided here). Fails on
# anything else, in particular "Cannot find module" from a bare src/... import.
#
# Usage: npm run build && bash scripts/smoke-start.sh
#
# Compose smoke test (#737): with SMOKE_COMPOSE=1 the script instead starts an
# isolated Compose project with empty volumes, waits for readiness, runs the
# seed, exercises a mock-mode round through the published port, restarts the
# app, and verifies seeded data persists with no duplicate migration.
#
# Usage: SMOKE_COMPOSE=1 bash scripts/smoke-start.sh
set -uo pipefail

if [ "${SMOKE_COMPOSE:-0}" = "1" ]; then
  compose_smoke() {
    local project="${SMOKE_PROJECT:-lyricsflip-smoke-$$}"
    local port="${SMOKE_PORT:-3999}"
    local base="http://127.0.0.1:${port}"
    local compose=(docker compose -p "$project" -f docker-compose.yml)
    local log="$(mktemp)"

    cleanup() {
      "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
      rm -f "$log"
    }
    trap cleanup EXIT

    echo "smoke-compose: starting isolated project '$project' with empty volumes"
    if ! "${compose[@]}" up -d --build >"$log" 2>&1; then
      echo "smoke-compose: compose up failed" >&2
      tail -n 60 "$log" >&2
      return 1
    fi

    # Wait for readiness through the published port.
    local ready=""
    for _ in $(seq 1 120); do
      if curl -fsS "${base}/health" >/dev/null 2>&1 || curl -fsS "${base}/" >/dev/null 2>&1; then
        ready=1
        break
      fi
      sleep 1
    done
    if [ -z "$ready" ]; then
      echo "smoke-compose: app did not become ready on ${base}" >&2
      "${compose[@]}" logs --no-color >&2 || true
      return 1
    fi
    echo "smoke-compose: app is ready on ${base}"

    # Run the seed.
    if ! "${compose[@]}" exec -T app npm run seed >"$log" 2>&1; then
      echo "smoke-compose: seed failed" >&2
      tail -n 60 "$log" >&2
      return 1
    fi
    echo "smoke-compose: seed completed"

    # Exercise a mock-mode round through the published port.
    local round
    round="$(curl -fsS -X POST "${base}/api/rounds/mock" -H 'Content-Type: application/json' -d '{}' 2>/dev/null || true)"
    if [ -z "$round" ]; then
      echo "smoke-compose: mock-mode round request failed" >&2
      return 1
    fi
    echo "smoke-compose: mock-mode round responded"

    # Restart the app and verify persistence + no duplicate migration.
    if ! "${compose[@]}" restart app >"$log" 2>&1; then
      echo "smoke-compose: restart failed" >&2
      tail -n 60 "$log" >&2
      return 1
    fi
    ready=""
    for _ in $(seq 1 120); do
      if curl -fsS "${base}/health" >/dev/null 2>&1 || curl -fsS "${base}/" >/dev/null 2>&1; then
        ready=1
        break
      fi
      sleep 1
    done
    if [ -z "$ready" ]; then
      echo "smoke-compose: app did not become ready after restart" >&2
      "${compose[@]}" logs --no-color >&2 || true
      return 1
    fi

    local logs
    logs="$("${compose[@]}" logs --no-color app 2>&1 || true)"
    if printf '%s' "$logs" | grep -Eqi "duplicate migration|migration .* already applied|already exists"; then
      echo "smoke-compose: duplicate migration detected after restart" >&2
      return 1
    fi

    local snippet
    snippet="$(curl -fsS "${base}/api/snippets?limit=1" 2>/dev/null || true)"
    if [ -z "$snippet" ] || [ "$snippet" = "[]" ]; then
      echo "smoke-compose: seeded snippet not served after restart" >&2
      return 1
    fi
    echo "smoke-compose: seeded data persisted across restart with no duplicate migration"
    return 0
  }

  compose_smoke
  exit $?
fi

if [ ! -f dist/main.js ]; then
  echo "dist/main.js not found; run npm run build first" >&2
  exit 1
fi

log="$(mktemp)"
NODE_ENV=test \
PORT="${SMOKE_PORT:-3999}" \
HOST=127.0.0.1 \
LOG_LEVEL=info \
JWT_SECRET="smoke-test-secret-that-is-at-least-32-characters" \
DB_HOST=127.0.0.1 \
DB_PORT="${SMOKE_DB_PORT:-1}" \
DB_USERNAME=smoke \
DB_PASSWORD=smoke \
DB_NAME=smoke \
  node dist/main.js >"$log" 2>&1 &
pid=$!

result=""
for _ in $(seq 1 90); do
  if grep -q "Cannot find module" "$log"; then result="fail"; break; fi
  if grep -q "Config validation error" "$log"; then result="fail"; break; fi
  if grep -q "Application is running" "$log"; then result="pass"; break; fi
  if grep -Eq "Unable to connect to the database|ECONNREFUSED" "$log"; then result="pass"; break; fi
  if ! kill -0 "$pid" 2>/dev/null; then result="fail"; break; fi
  sleep 1
done

kill "$pid" 2>/dev/null
wait "$pid" 2>/dev/null

if [ "$result" = "pass" ]; then
  echo "smoke-start: the compiled app loads (stopped at: $(grep -Eo 'Application is running|Unable to connect to the database|ECONNREFUSED' "$log" | head -1))"
  exit 0
fi
echo "smoke-start: the compiled app failed to start${result:+ ($result)}" >&2
tail -n 40 "$log" >&2
exit 1
