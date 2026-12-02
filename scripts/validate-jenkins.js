// Validate the Jenkins pipeline against the real controller and kind cluster.
// Drives four real builds through the Jenkins REST API:
//   A. main            -> all gates, staging, pause at approval, approve, production (zero downtime)
//   B. main            -> pause at approval, decline -> production untouched
//   C. demo/broken-test-> unit tests fail -> nothing built, pushed or deployed
//   D. main + BREAK_DEPLOY -> release never Ready -> automatic rollback, staging never down
import * as L from './lib.js';

const REGISTRY = 'http://localhost:5001';
const registryTags = async () => (await L.getJson(`${REGISTRY}/v2/shippulse/tags/list`))?.tags || [];

// Hit a URL continuously while a deploy runs; any non-200 is user-visible downtime.
function poller(base) {
  const stats = { ok: 0, failed: 0, commits: new Set(), stop: false };
  stats.done = (async () => {
    while (!stats.stop) {
      try {
        const res = await fetch(`${base}/version`, { signal: AbortSignal.timeout(2000) });
        if (res.ok) { stats.ok++; stats.commits.add((await res.json()).buildNumber); } else stats.failed++;
      } catch { stats.failed++; }
      await L.sleep(100);
    }
  })();
  return stats;
}

L.header('Lab 7 — Jenkins pipeline validation (real builds, real cluster)');
const main = L.headSha('origin/main');
const broken = L.headSha('origin/demo/broken-test');
L.info(`origin/main = ${L.short(main)}   origin/demo/broken-test = ${L.short(broken)}`);

// ---------------------------------------------------------------- pipeline as code
L.section('Jenkins is configured as code');
const job = (await L.jenkins('/job/shippulse/api/json')).body;
const params = (job.property || []).flatMap((p) => p.parameterDefinitions || []).map((p) => p.name);
L.check('Job "shippulse" was created by JCasC/Job DSL with BRANCH and BREAK_DEPLOY parameters',
  params.includes('BRANCH') && params.includes('BREAK_DEPLOY'), `parameters: ${params.join(', ')}`);

// ---------------------------------------------------------------- A. happy path
L.section('A. main: build -> staging -> approval -> production');
const prodBefore = await L.version(L.PRODUCTION);
const a = await L.triggerBuild({ BRANCH: 'main' });
let r = await L.waitForBuild(a);
const stA = await L.stageMap(a);
const gates = ['Unit tests', 'Lint JS', 'Lint Dockerfile', 'Validate manifests'];
const gateOk = gates.every((g) => stA[g]?.status === 'SUCCESS');
const latestStart = Math.max(...gates.map((g) => stA[g].startMs));
const earliestEnd = Math.min(...gates.map((g) => stA[g].startMs + stA[g].durationMs));
L.check(`Build #${a}: 4 quality gates passed and ran in parallel`, gateOk && latestStart < earliestEnd,
  gates.map((g) => `${g} ${stA[g]?.durationMs} ms`).join(', '));
const tagA = `${main.slice(0, 12)}-b${a}`;
L.check('Image pushed to the registry with an immutable commit+build tag', (await registryTags()).includes(tagA), `shippulse:${tagA}`);
const stagingA = await L.version(L.STAGING);
L.check('Staging serves the new build (verified via /version, not kubectl)',
  stagingA?.commit === main && stagingA?.buildNumber === String(a) && stagingA?.builtBy === 'jenkins',
  JSON.stringify(stagingA));
const prodPaused = await L.version(L.PRODUCTION);
L.check('Pipeline paused at "Approve production"; production still on the previous build',
  r.state === 'PAUSED' && prodPaused?.buildNumber === prodBefore?.buildNumber,
  `state ${r.state}, production build #${prodPaused?.buildNumber}`);

const pollA = poller(L.PRODUCTION);
await L.approve(a);
r = await L.waitForBuild(a);
pollA.stop = true; await pollA.done;
const prodA = await L.version(L.PRODUCTION);
L.check('After approval production serves the same build that passed staging',
  r.state === 'SUCCESS' && prodA?.buildNumber === String(a) && prodA?.commit === main, JSON.stringify(prodA));
L.check('Production rollout had zero failed requests (maxUnavailable 0 + readiness gate)',
  pollA.failed === 0 && pollA.ok > 20, `${pollA.ok} OK / ${pollA.failed} failed, builds seen: ${[...pollA.commits].join(' -> ')}`);
const history = L.sh('kubectl -n shippulse-production rollout history deploy/shippulse');
L.check('`kubectl rollout history` records which Jenkins build made each revision',
  history.includes(`jenkins #${a} ${main.slice(0, 7)}`), history.split('\n').slice(-2).join(' | ').trim());
const totalA = Object.values(stA).reduce((s, x) => s + x.durationMs, 0);
L.info(`stage durations (build #${a}): ${Object.entries(stA).map(([k, v]) => `${k}=${(v.durationMs / 1000).toFixed(1)}s`).join(', ')}`);
L.info(`sum of stage time ${(totalA / 1000).toFixed(1)} s (excluding the human approval wait)`);

// ---------------------------------------------------------------- B. decline
L.section('B. main: approval declined');
const b = await L.triggerBuild({ BRANCH: 'main' });
r = await L.waitForBuild(b);
await L.decline(b);
r = await L.waitForBuild(b);
const prodB = await L.version(L.PRODUCTION);
const stagingB = await L.version(L.STAGING);
L.check(`Build #${b} declined at the approval gate -> ABORTED, production untouched`,
  r.state === 'ABORTED' && prodB?.buildNumber === String(a) && stagingB?.buildNumber === String(b),
  `result ${r.state}; staging #${stagingB?.buildNumber}, production #${prodB?.buildNumber}`);

// ---------------------------------------------------------------- C. broken commit
L.section('C. demo/broken-test: a commit that breaks a unit test');
const tagsBefore = await registryTags();
const c = await L.triggerBuild({ BRANCH: 'demo/broken-test' });
r = await L.waitForBuild(c);
const stC = await L.stageMap(c);
const logC = await L.consoleText(c);
L.check(`Build #${c} FAILED in the "Unit tests" gate`,
  r.state === 'FAILURE' && stC['Unit tests']?.status === 'FAILED', `result ${r.state}, Unit tests ${stC['Unit tests']?.status}`);
const skipped = ['Build image', 'Smoke test image', 'Push image', 'Deploy staging']
  .filter((s) => logC.includes(`Stage "${s}" skipped due to earlier failure(s)`));
L.check('Build, smoke, push and deploy stages were all skipped', skipped.length === 4, skipped.join(', '));
const tagsAfter = await registryTags();
L.check('No image for the broken commit exists in the registry',
  !tagsAfter.some((t) => t.startsWith(broken.slice(0, 12))) && tagsAfter.length === tagsBefore.length,
  `${tagsAfter.length} tags before and after`);
const stagingC = await L.version(L.STAGING);
L.check('Staging still serves the last good build', stagingC?.buildNumber === String(b), JSON.stringify(stagingC));

// ---------------------------------------------------------------- D. bad release -> rollback
L.section('D. main + BREAK_DEPLOY: a release that starts but never becomes Ready');
const pollD = poller(L.STAGING);
const t0 = Date.now();
const d = await L.triggerBuild({ BRANCH: 'main', BREAK_DEPLOY: 'true' });
r = await L.waitForBuild(d);
pollD.stop = true; await pollD.done;
const stD = await L.stageMap(d);
const logD = await L.consoleText(d);
L.check(`Build #${d} FAILED at "Deploy staging" and never reached approval`,
  r.state === 'FAILURE' && stD['Deploy staging']?.status === 'FAILED' && logD.includes('Stage "Approve production" skipped'),
  `result ${r.state}, Deploy staging ${stD['Deploy staging']?.status}`);
L.check('deploy.sh detected the stalled rollout and ran `kubectl rollout undo`',
  logD.includes('rollout did not complete') && logD.includes('rolled back'),
  (logD.match(/deploy: rolled back.*$/m) || [''])[0].replace(/^\[[^\]]+\]\s*/, ''));
const stagingD = await L.version(L.STAGING);
L.check('Staging is back on the previous good build', stagingD?.buildNumber === String(b), JSON.stringify(stagingD));
L.check('Users saw zero failed requests during the bad deploy and rollback',
  pollD.failed === 0 && pollD.ok > 50,
  `${pollD.ok} OK / ${pollD.failed} failed over ${((Date.now() - t0) / 1000).toFixed(0)} s; builds seen: ${[...pollD.commits].join(', ')}`);
// The broken Pod is deleted by the undo but terminates gracefully (preStop), so wait for it to go.
const failFlags = () => L.sh('kubectl -n shippulse-staging get pods -l app=shippulse -o jsonpath="{range .items[*]}{.spec.containers[0].env[1].value}{\\" \\"}{end}"');
let notReady = failFlags();
for (let i = 0; i < 20 && notReady.includes('1'); i++) { await L.sleep(2000); notReady = failFlags(); }
L.check('No broken (FAIL_READINESS=1) Pods remain after the rollback', !notReady.includes('1'), `FAIL_READINESS per Pod: ${notReady}`);

L.summary();
