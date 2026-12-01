#!/usr/bin/env bash
# Deploy one environment of the kind cluster (used by the Jenkinsfile).
#   usage: deploy.sh <staging|production>
#   env:   IMAGE, GIT_SHA, BUILD_NUMBER, APP_URL   (FAIL_READINESS=1 simulates a bad release)
# Gates, in order: rollout must complete -> live service must report GIT_SHA.
# If either gate fails, the Deployment is rolled back to the previous ReplicaSet and the stage fails.
set -euo pipefail
ENV_NAME="$1"; NS="shippulse-${ENV_NAME}"
: "${IMAGE:?}" "${GIT_SHA:?}" "${APP_URL:?}"
CAUSE="jenkins #${BUILD_NUMBER:-?} ${GIT_SHA:0:7} ${IMAGE##*/}"

kubectl kustomize "k8s/overlays/${ENV_NAME}" \
  | sed -e "s|__IMAGE__|${IMAGE}|" \
        -e "s|__DEPLOY_ENV__|${ENV_NAME}|" \
        -e "s|\"\{0,1\}__FAIL_READINESS__\"\{0,1\}|\"${FAIL_READINESS:-0}\"|" \
        -e "s|\"\{0,1\}__CHANGE_CAUSE__\"\{0,1\}|\"${CAUSE}\"|" \
  | kubectl apply -f -

rollback() {
  echo "deploy: $1 — rolling back ${NS}/shippulse"
  kubectl -n "$NS" get pods -l app=shippulse -o wide || true
  if [ "$(kubectl -n "$NS" rollout history deploy/shippulse | grep -cE '^[0-9]+ ')" -gt 1 ]; then
    kubectl -n "$NS" rollout undo deploy/shippulse
    kubectl -n "$NS" rollout status deploy/shippulse --timeout=120s
    echo "deploy: rolled back; now serving $(curl -fsS --max-time 5 "${APP_URL}/version" || echo '?')"
  else
    echo "deploy: first release in ${NS} — nothing to roll back to"
  fi
  exit 1
}

kubectl -n "$NS" rollout status deploy/shippulse --timeout=90s || rollback "rollout did not complete"
bash "$(dirname "$0")/verify-version.sh" "$APP_URL" "$GIT_SHA" 60 6 || rollback "live service is not serving ${GIT_SHA:0:7}"
kubectl -n "$NS" rollout history deploy/shippulse | tail -4
