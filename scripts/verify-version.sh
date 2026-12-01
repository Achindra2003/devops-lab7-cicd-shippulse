#!/usr/bin/env bash
# Post-deploy verification shared by Jenkins and GitHub Actions.
# A deploy only counts when the LIVE service reports the expected commit
# N times in a row (so every replica behind the load balancer is the new one).
#   usage: verify-version.sh <base-url> <expected-sha> [timeout-seconds] [consecutive]
set -euo pipefail
URL="$1"; SHA="$2"; TIMEOUT="${3:-120}"; NEED="${4:-6}"
deadline=$(( $(date +%s) + TIMEOUT )); streak=0; seen=""
echo "verify: waiting for ${URL}/version to report ${SHA:0:12} (${NEED} in a row, ${TIMEOUT}s max)"
while [ "$(date +%s)" -lt "$deadline" ]; do
  body=$(curl -fsS --max-time 5 "${URL}/version" 2>/dev/null || true)
  got=$(printf '%s' "$body" | sed -n 's/.*"commit":"\([^"]*\)".*/\1/p')
  if [ "$got" = "$SHA" ]; then
    streak=$((streak + 1))
    if [ "$streak" -ge "$NEED" ]; then echo "verify: OK — ${URL} serves ${SHA:0:12}: ${body}"; exit 0; fi
  else
    streak=0
    [ "$got" != "$seen" ] && echo "verify: still serving '${got:-no response}'" && seen="$got"
  fi
  sleep 2
done
echo "verify: FAILED — ${URL} did not serve ${SHA:0:12} within ${TIMEOUT}s (last: ${body:-no response})"
exit 1
