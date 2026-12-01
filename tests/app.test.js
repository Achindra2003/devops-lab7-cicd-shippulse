import test from 'node:test';
import assert from 'node:assert/strict';

Object.assign(process.env, {
  APP_VERSION: '1.2.3',
  GIT_SHA: 'abc1234',
  BUILD_NUMBER: '42',
  BUILT_BY: 'jenkins',
  DEPLOY_ENV: 'staging',
  POD_NAME: 'shippulse-test',
});

const { default: server, buildInfo, runtimeInfo } = await import('../server.js');

test('buildInfo falls back to safe defaults when nothing is stamped', () => {
  assert.deepEqual(buildInfo({}), { version: '0.0.0-dev', commit: 'unknown', buildNumber: null, builtBy: 'local', builtAt: null });
});

test('runtimeInfo detects the platform', () => {
  assert.equal(runtimeInfo({ KUBERNETES_SERVICE_HOST: '10.96.0.1' }).platform, 'kubernetes');
  assert.equal(runtimeInfo({ RENDER: 'true' }).platform, 'render');
  assert.equal(runtimeInfo({}).platform, 'local');
});

test('ShipPulse HTTP contract', async (t) => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p, method = 'GET') => {
    const res = await fetch(base + p, { method });
    const type = res.headers.get('content-type') || '';
    return { status: res.status, body: type.includes('json') ? await res.json() : await res.text() };
  };

  await t.test('/healthz and /readyz are 200', async () => {
    assert.equal((await get('/healthz')).status, 200);
    assert.equal((await get('/readyz')).status, 200);
  });

  await t.test('/version reports the build stamp the pipeline verifies', async () => {
    const { body } = await get('/version');
    assert.equal(body.commit, 'abc1234');
    assert.equal(body.buildNumber, '42');
    assert.equal(body.builtBy, 'jenkins');
  });

  await t.test('/api/info carries student, build and runtime', async () => {
    const { body } = await get('/api/info');
    assert.equal(body.student.regNo, '2547105');
    assert.equal(body.runtime.environment, 'staging');
    assert.equal(body.runtime.instance, 'shippulse-test');
  });

  await t.test('FAIL_READINESS=1 makes /readyz 503 but keeps /healthz 200', async () => {
    process.env.FAIL_READINESS = '1';
    try {
      assert.equal((await get('/readyz')).status, 503);
      assert.equal((await get('/healthz')).status, 200);
    } finally {
      delete process.env.FAIL_READINESS;
    }
  });

  await t.test('dashboard is served; path traversal is not', async () => {
    const page = await get('/');
    assert.equal(page.status, 200);
    assert.match(page.body, /ShipPulse/);
    assert.equal((await get('/../server.js')).status, 404);
    assert.equal((await get('/%2e%2e/server.js')).status, 404);
  });

  await t.test('writes are rejected (read-only service)', async () => {
    assert.equal((await get('/version', 'POST')).status, 405);
  });

  await new Promise((r) => server.close(r));
});
