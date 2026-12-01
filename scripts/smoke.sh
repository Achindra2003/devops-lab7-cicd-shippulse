#!/usr/bin/env bash
# Smoke-test a freshly built image BEFORE it is pushed: start it, wait for /healthz,
# check the build stamp, then remove it. Shared by Jenkins and GitHub Actions.
#   usage: smoke.sh <image> <expected-sha>
#   SMOKE_NETWORK=kind  -> run on that Docker network and reach it by name (Jenkins in a container)
#   unset               -> publish a random host port and reach it on localhost (GitHub runner)
set -euo pipefail
IMAGE="$1"; SHA="$2"; NAME="smoke-$(date +%s)-$$"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

if [ -n "${SMOKE_NETWORK:-}" ]; then
  docker run -d --name "$NAME" --network "$SMOKE_NETWORK" --read-only -e DEPLOY_ENV=smoke "$IMAGE" >/dev/null
  BASE="http://${NAME}:3000"
else
  docker run -d --name "$NAME" -p 127.0.0.1::3000 --read-only -e DEPLOY_ENV=smoke "$IMAGE" >/dev/null
  BASE="http://$(docker port "$NAME" 3000/tcp | head -1)"
fi

for _ in $(seq 1 20); do
  if curl -fsS --max-time 2 "$BASE/healthz" >/dev/null 2>&1; then
    curl -fsS "$BASE/readyz" >/dev/null
    bash "$(dirname "$0")/verify-version.sh" "$BASE" "$SHA" 10 1
    echo "smoke: OK ($IMAGE)"
    exit 0
  fi
  sleep 1
done
echo "smoke: FAILED — container never became healthy"; docker logs "$NAME" || true
exit 1
