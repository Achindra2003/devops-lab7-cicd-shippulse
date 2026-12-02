// Shared helpers for the validation suites: PASS/FAIL checks, shell, HTTP, Jenkins REST client.
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const sh = (cmd, opts = {}) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
export const trySh = (cmd) => { try { return sh(cmd); } catch (e) { return null; } };
export const short = (sha) => (sha || '').slice(0, 7);

// Pin every kubectl call (ours and child scripts like deploy.sh) to the shippulse cluster, whatever the
// current kubectl context is — another kind cluster created on the same machine switches it silently.
if (!process.env.SHIPPULSE_KUBECONFIG_PINNED) {
  const file = path.join(os.tmpdir(), 'shippulse-kubeconfig');
  fs.writeFileSync(file, execSync('kind get kubeconfig --name shippulse', { encoding: 'utf8' }));
  process.env.KUBECONFIG = file;
  process.env.SHIPPULSE_KUBECONFIG_PINNED = '1';
}

// ---------- check collector ----------
const results = [];
export function header(title) {
  console.log(`\n${'='.repeat(78)}\n ${title}\n ShipPulse — DevOps Lab 7 — Achindra Sharma (2547105)\n${'='.repeat(78)}`);
}
export function section(title) { console.log(`\n--- ${title}`); }
export function info(msg) { console.log(`    ${msg}`); }
export function check(name, ok, detail = '') {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
  return !!ok;
}
export function summary() {
  const passed = results.filter((r) => r.ok).length;
  console.log(`\n${'-'.repeat(78)}\nRESULT: ${passed}/${results.length} checks passed`);
  process.exit(passed === results.length ? 0 : 1);
}

// ---------- HTTP ----------
export async function getJson(url, timeoutMs = 5000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' });
    return res.ok ? await res.json() : null;
  } catch { return null; }
}

// ---------- Jenkins REST ----------
const JENKINS = process.env.JENKINS_URL || 'http://localhost:8080';
const JOB = `${JENKINS}/job/shippulse`;

function adminPassword() {
  if (process.env.JENKINS_ADMIN_PASSWORD) return process.env.JENKINS_ADMIN_PASSWORD;
  const m = fs.readFileSync('jenkins/.env', 'utf8').match(/^JENKINS_ADMIN_PASSWORD=(.*)$/m);
  if (!m) throw new Error('admin password not found in jenkins/.env');
  return m[1].trim();
}

let session = null;   // crumb is bound to the session cookie
async function jenkinsSession() {
  if (session) return session;
  const auth = 'Basic ' + Buffer.from(`admin:${adminPassword()}`).toString('base64');
  const res = await fetch(`${JENKINS}/crumbIssuer/api/json`, { headers: { Authorization: auth } });
  if (!res.ok) throw new Error(`crumb request failed: HTTP ${res.status}`);
  const { crumbRequestField, crumb } = await res.json();
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  session = { Authorization: auth, [crumbRequestField]: crumb, Cookie: cookie };
  return session;
}

export async function jenkins(path, { method = 'GET', form } = {}) {
  const headers = await jenkinsSession();
  const res = await fetch(path.startsWith('http') ? path : `${JENKINS}${path}`, {
    method,
    headers: form ? { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' } : headers,
    body: form ? new URLSearchParams(form).toString() : undefined,
    redirect: 'manual',
  });
  if (res.status >= 400) throw new Error(`${method} ${path}: HTTP ${res.status}`);
  const type = res.headers.get('content-type') || '';
  return { res, body: type.includes('json') ? await res.json() : await res.text() };
}

/** Queue a build with parameters; resolves to the build number once it leaves the queue. */
export async function triggerBuild(params = {}) {
  const { res } = await jenkins('/job/shippulse/buildWithParameters', { method: 'POST', form: { BRANCH: 'main', BREAK_DEPLOY: 'false', ...params } });
  const queueUrl = res.headers.get('location');
  for (let i = 0; i < 120; i++) {
    const { body } = await jenkins(`${queueUrl}api/json`);
    if (body.executable?.number) return body.executable.number;
    await sleep(2000);
  }
  throw new Error('build never left the queue');
}

export const buildInfo = async (n) => (await jenkins(`/job/shippulse/${n}/api/json`)).body;
export const buildStages = async (n) => (await jenkins(`/job/shippulse/${n}/wfapi/describe`)).body;
export const pendingInputs = async (n) => (await jenkins(`/job/shippulse/${n}/wfapi/pendingInputActions`)).body;
export const consoleText = async (n) => (await jenkins(`/job/shippulse/${n}/consoleText`)).body;
export const approve = (n) => jenkins(`/job/shippulse/${n}/input/Promote/proceedEmpty`, { method: 'POST' });
export const decline = (n) => jenkins(`/job/shippulse/${n}/input/Promote/abort`, { method: 'POST' });

/** Wait until the build finishes or pauses at the approval input. */
export async function waitForBuild(n, { timeoutMs = 15 * 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const b = await buildInfo(n);
    if (!b.building) return { state: b.result, build: b };
    if ((await pendingInputs(n)).length) return { state: 'PAUSED', build: b };
    await sleep(3000);
  }
  throw new Error(`build #${n} did not finish in time`);
}

/** Map of stage name -> { status, startMs, durationMs } from the Pipeline REST API. */
export async function stageMap(n) {
  const out = {};
  for (const s of (await buildStages(n)).stages || []) {
    out[s.name] = { status: s.status, startMs: s.startTimeMillis, durationMs: s.durationMillis };
  }
  return out;
}

export const STAGING = 'http://localhost:8081';
export const PRODUCTION = 'http://localhost:8082';
export const version = (base) => getJson(`${base}/version`);
export const headSha = (ref = 'origin/main') => { trySh('git fetch -q origin'); return sh(`git rev-parse ${ref}`); };
