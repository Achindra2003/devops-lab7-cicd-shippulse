// Build and start the Jenkins controller (JCasC), generating an admin password once.
import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

const ENV_FILE = 'jenkins/.env';
if (!fs.existsSync(ENV_FILE)) {
  fs.writeFileSync(ENV_FILE, `JENKINS_ADMIN_PASSWORD=${crypto.randomBytes(18).toString('base64url')}\n`);
  console.log(`generated admin password in ${ENV_FILE}`);
}
if (!fs.existsSync('jenkins/.secrets/kubeconfig')) {
  console.error('jenkins/.secrets/kubeconfig missing: run `npm run cluster:up` first');
  process.exit(1);
}
execSync('docker compose -f jenkins/docker-compose.yml up -d --build', { stdio: 'inherit' });

const deadline = Date.now() + 180_000;
while (Date.now() < deadline) {
  try {
    const res = await fetch('http://localhost:8080/login');
    if (res.ok) {
      console.log('Jenkins is up: http://localhost:8080  (user admin, password in jenkins/.env)');
      process.exit(0);
    }
  } catch { /* still starting */ }
  await new Promise((r) => setTimeout(r, 3000));
}
console.error('Jenkins did not answer within 3 minutes: docker logs shippulse-jenkins');
process.exit(1);
