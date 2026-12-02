// Measured comparison: a naive CD setup vs the ShipPulse pipeline, on the real kind cluster.
//   1. Mutable ":latest" tag     -> a new image is never rolled out, and rollback cannot go back
//   2. Rebuild per environment   -> production runs bytes that were never tested
//   3. Unverified deploy         -> `kubectl set image` exits 0 while users get HTTP 500s
// Run after `npm run validate:jenkins` (it needs a good image in shippulse-staging).
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import * as L from './lib.js';

const REG = 'localhost:5001/shippulse';
const NS = 'shippulse-naive';
const applyNaive = (image) => L.sh(`kubectl apply -f -`, { input: fs.readFileSync('k8s/naive/naive.yaml', 'utf8').replace('__IMAGE__', image), stdio: ['pipe', 'pipe', 'pipe'] });
const build = (tag, sha) => L.sh(`docker build -q --build-arg GIT_SHA=${sha} --build-arg BUILT_BY=naive --build-arg BUILD_TIME=${new Date().toISOString()} -t ${tag} .`);
const push = (tag) => L.sh(`docker push -q ${tag}`);
// Ask the Service from inside the cluster (the naive namespace has no host port): busybox wget in an app Pod.
const inCluster = (url) => L.trySh(`kubectl -n ${NS} exec deploy/shippulse -- wget -qO- -T 3 ${url}`) || '';
// Retried: right after a new Service is created, kube-proxy may not have programmed it yet.
async function servedCommit(url) {
  for (let i = 0; i < 10; i++) {
    const m = inCluster(url).match(/"commit":"([^"]*)"/);
    if (m) return m[1];
    await L.sleep(1500);
  }
  return null;
}

// In-cluster poller Pod: a request every 200 ms for N seconds against a Service.
// Applied as JSON so no shell quoting is involved (this script also runs under Windows cmd).
function startPoller(name, url, seconds) {
  L.trySh(`kubectl -n ${NS} delete pod ${name} --now`);
  const script = `ok=0; f=0; end=$(( $(date +%s) + ${seconds} )); while [ $(date +%s) -lt $end ]; do ` +
    `if curl -fs -m 2 ${url} >/dev/null; then ok=$((ok+1)); else f=$((f+1)); fi; sleep 0.2; done; echo RESULT $ok $f`;
  const pod = { apiVersion: 'v1', kind: 'Pod', metadata: { name, namespace: NS },
    spec: { restartPolicy: 'Never', containers: [{ name: 'poll', image: 'curlimages/curl:8.11.1', command: ['sh', '-c', script] }] } };
  L.sh('kubectl apply -f -', { input: JSON.stringify(pod), stdio: ['pipe', 'pipe', 'pipe'] });
  L.sh(`kubectl -n ${NS} wait --for=condition=Ready pod/${name} --timeout=120s`);
  return async () => {
    L.sh(`kubectl -n ${NS} wait --for=jsonpath={.status.phase}=Succeeded pod/${name} --timeout=${seconds + 60}s`);
    const [, ok, failed] = L.sh(`kubectl -n ${NS} logs ${name}`).match(/RESULT (\d+) (\d+)/).map(Number);
    L.trySh(`kubectl -n ${NS} delete pod ${name} --now`);
    return { ok, failed };
  };
}

// Git Bash on Windows (plain `bash` may resolve to WSL), plain bash elsewhere.
const BASH = process.platform === 'win32' && fs.existsSync('C:/Program Files/Git/bin/bash.exe') ? '"C:/Program Files/Git/bin/bash.exe"' : 'bash';

L.header('Lab 7 — Naive CD vs the ShipPulse pipeline (measured)');
const good = L.sh('kubectl -n shippulse-staging get deploy shippulse -o jsonpath={.spec.template.spec.containers[0].image}');
const goodSha = (await L.version(L.STAGING))?.commit;
L.info(`known-good staging image: ${good}`);

// ---------------------------------------------------------------- 1. latest tag
L.section('1. Mutable :latest tag');
build(`${REG}:latest`, 'naive-v1'); push(`${REG}:latest`);
L.trySh(`kubectl delete namespace ${NS} --wait=true`);
applyNaive(`${REG}:latest`);
L.sh(`kubectl -n ${NS} rollout status deploy/shippulse --timeout=120s`);
const svc = `http://shippulse.${NS}`;
L.info(`v1 deployed, serving ${(await servedCommit(svc + "/version"))}`);
build(`${REG}:latest`, 'naive-v2'); push(`${REG}:latest`);
const applyOut = applyNaive(`${REG}:latest`);
await L.sleep(20_000);
const afterApply = (await servedCommit(svc + "/version"));
L.check('Naive: pushing a new :latest and re-applying changes nothing — old code keeps running',
  /deployment.apps\/shippulse unchanged/.test(applyOut) && afterApply === 'naive-v1',
  `apply: "${applyOut.split('\n').find((l) => l.includes('deployment'))}"; 20 s later serving ${afterApply}`);
L.sh(`kubectl -n ${NS} rollout restart deploy/shippulse`);
L.sh(`kubectl -n ${NS} rollout status deploy/shippulse --timeout=120s`);
const afterRestart = (await servedCommit(svc + "/version"));
L.sh(`kubectl -n ${NS} rollout undo deploy/shippulse`);
L.sh(`kubectl -n ${NS} rollout status deploy/shippulse --timeout=120s`);
const afterUndo = (await servedCommit(svc + "/version"));
L.check('Naive: after a forced restart, `rollout undo` cannot return to v1 (both revisions say :latest)',
  afterRestart === 'naive-v2' && afterUndo === 'naive-v2', `restart -> ${afterRestart}, undo -> ${afterUndo}`);
const prodHistory = L.sh('kubectl -n shippulse-production rollout history deploy/shippulse');
L.check('Pipeline: every revision has its own tag, so each deploy rolls out and undo has a real target',
  (prodHistory.match(/jenkins #\d+/g) || []).length >= 2, prodHistory.split('\n').filter((l) => /jenkins/.test(l)).slice(-2).join(' | ').replace(/\s+/g, ' '));

// ---------------------------------------------------------------- 2. rebuild per environment
L.section('2. Rebuild the same commit for each environment');
const idStaging = build(`${REG}:naive-staging`, goodSha);
await L.sleep(1100);   // BUILD_TIME differs, exactly as it would in two separate pipeline runs
const idProd = build(`${REG}:naive-prod`, goodSha);
L.check('Naive: two builds of the same commit produce different images', idStaging !== idProd,
  `${idStaging.slice(7, 19)} vs ${idProd.slice(7, 19)}`);
const prodImage = L.sh('kubectl -n shippulse-production get deploy shippulse -o jsonpath={.spec.template.spec.containers[0].image}');
const stagingHistory = L.sh('kubectl -n shippulse-staging rollout history deploy/shippulse');
L.check('Pipeline: the production image tag is one that staging ran and verified first',
  stagingHistory.includes(prodImage.split('/').pop()), `production runs ${prodImage.split('/').pop()}`);

// ---------------------------------------------------------------- 3. unverified deploy
L.section('3. A release that starts fine but answers every request with HTTP 500');
// A hard crash is caught even by Kubernetes defaults (the Pod never becomes available, so the
// rollout stalls with the old Pods still serving). The dangerous release is one that RUNS but is broken.
const crash = `${REG}:broken-500`;
const broken500 = "require('http').createServer((q, s) => { s.statusCode = 500; s.end('boom'); }).listen(3000)";
execSync(`docker build -q -t ${crash} -`, { input: `FROM ${good}\nCMD ["node", "-e", ${JSON.stringify(broken500)}]\n`, stdio: ['pipe', 'ignore', 'inherit'] });
push(crash);

applyNaive(good);
L.sh(`kubectl -n ${NS} rollout status deploy/shippulse --timeout=120s`);
let stop = startPoller('poll-naive', svc + '/version', 60);
const t0 = Date.now();
const naiveExit = (() => { try { L.sh(`kubectl -n ${NS} set image deploy/shippulse app=${crash}`); return 0; } catch (e) { return e.status; } })();
const naiveReturned = Date.now() - t0;
const naive = await stop();
L.check('Naive: the deploy command "succeeds" (exit 0) in under a second', naiveExit === 0 && naiveReturned < 3000, `exit ${naiveExit} after ${naiveReturned} ms`);
L.check('Naive: the rollout completes and users get HTTP 500s — no probe ever looked at the app', naive.failed > 0,
  `${naive.ok} OK / ${naive.failed} failed in 60 s (${((naive.failed / (naive.ok + naive.failed)) * 100).toFixed(0)}% errors)`);

stop = startPoller('poll-gated', 'http://shippulse.shippulse-staging/version', 120);
const gatedExit = (() => {
  try {
    execSync(`${BASH} scripts/deploy.sh staging`, { stdio: 'ignore', env: { ...process.env, IMAGE: crash, GIT_SHA: 'crash', BUILD_NUMBER: 'naive', APP_URL: L.STAGING } });
    return 0;
  } catch (e) { return e.status; }
})();
const gated = await stop();
L.check('Pipeline: deploy.sh fails the stage (non-zero) and rolls back', gatedExit !== 0 && (await L.version(L.STAGING))?.commit === goodSha,
  `exit ${gatedExit}; staging serves ${L.short((await L.version(L.STAGING))?.commit)}`);
L.check('Pipeline: zero failed requests during the bad deploy and rollback', gated.failed === 0 && gated.ok > 100, `${gated.ok} OK / ${gated.failed} failed in 120 s`);

L.trySh(`kubectl delete namespace ${NS} --wait=false`);
L.summary();
