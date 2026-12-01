/**
 * ShipPulse — a tiny service that reports exactly which build is running (zero dependencies)
 * MCA Trimester 5 - DevOps Lab 7
 * Author: Achindra Sharma (2547105) — 4MCA A
 *
 * Every image is stamped at build time with the commit, build number and the CI system
 * that built it (Jenkins or GitHub Actions). Pipelines then verify a deployment by
 * asking the running service "which commit are you?" instead of trusting `kubectl`
 * or a deploy hook's 200 response.
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = parseInt(process.env.PORT || '3000', 10);
const startedAt = Date.now();

export const student = { name: 'Achindra Sharma', regNo: '2547105', class: '4MCA A' };

// Build stamp: baked into the image as ENV by `docker build --build-arg ...`.
// Runtime: injected by the deploy target (Kubernetes manifest or Render env).
export function buildInfo(env = process.env) {
  return {
    version: env.APP_VERSION || '0.0.0-dev',
    commit: env.GIT_SHA || 'unknown',
    buildNumber: env.BUILD_NUMBER || null,
    builtBy: env.BUILT_BY || 'local',
    builtAt: env.BUILD_TIME || null,
  };
}

export function runtimeInfo(env = process.env) {
  return {
    environment: env.DEPLOY_ENV || 'local',
    platform: env.RENDER ? 'render' : env.KUBERNETES_SERVICE_HOST ? 'kubernetes' : 'local',
    instance: env.POD_NAME || env.RENDER_INSTANCE_ID || os.hostname(),
    node: env.NODE_NAME || null,
    uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
  };
}

// FAIL_READINESS simulates a release that starts but never becomes healthy:
// the pipeline must catch it and roll back before users see it.
const ready = () => process.env.FAIL_READINESS === '1';   // BUG (deliberate, demo branch): inverted check

const json = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };

function serveStatic(req, res) {
  const rel = req.url === '/' ? 'index.html' : decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return json(res, 404, { error: 'not found' });
  fs.readFile(file, (err, data) => {
    if (err) return json(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
  const url = req.url.split('?')[0];
  if (url === '/healthz') return json(res, 200, { status: 'ok' });
  if (url === '/readyz') return ready() ? json(res, 200, { status: 'ready' }) : json(res, 503, { status: 'not ready' });
  if (url === '/version') return json(res, 200, buildInfo());
  if (url === '/api/info') return json(res, 200, { student, build: buildInfo(), runtime: runtimeInfo(), ready: ready() });
  return serveStatic(req, res);
});

export default server;

// Start only when run directly (tests import the server without listening on PORT).
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  server.listen(PORT, () => console.log(`ShipPulse ${buildInfo().version} (${buildInfo().commit}) on :${PORT}`));
  const stop = (sig) => {
    console.log(`${sig} received, closing server`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
