// Create the local deploy target: registry + 3-node kind cluster wired to pull from it,
// plus an in-network kubeconfig for the Jenkins container. Safe to re-run.
import { execSync } from 'node:child_process';
import fs from 'node:fs';

const CLUSTER = 'shippulse';
const sh = (cmd, opts = {}) => execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
const tryRun = (cmd) => { try { return sh(cmd); } catch { return null; } };

if (!tryRun('docker inspect -f "{{.State.Running}}" kind-registry')) {
  console.log('registry: starting kind-registry on 127.0.0.1:5001');
  sh('docker run -d --restart=always -p 127.0.0.1:5001:5000 --name kind-registry registry:2');
} else console.log('registry: kind-registry already running');

if (!sh('kind get clusters').split(/\r?\n/).includes(CLUSTER)) {
  console.log('cluster: creating 3-node kind cluster (about 1 minute)');
  execSync(`kind create cluster --name ${CLUSTER} --config k8s/kind-cluster.yaml`, { stdio: 'inherit' });
} else console.log('cluster: already exists');

// Every node resolves localhost:5001 to the registry container over the kind network.
for (const node of sh(`kind get nodes --name ${CLUSTER}`).split(/\r?\n/).filter(Boolean)) {
  sh(`docker exec ${node} mkdir -p /etc/containerd/certs.d/localhost:5001`);
  execSync(`docker exec -i ${node} cp /dev/stdin /etc/containerd/certs.d/localhost:5001/hosts.toml`,
    { input: '[host."http://kind-registry:5000"]\n' });
}
tryRun('docker network connect kind kind-registry');

fs.mkdirSync('jenkins/.secrets', { recursive: true });
fs.writeFileSync('jenkins/.secrets/kubeconfig', sh(`kind get kubeconfig --internal --name ${CLUSTER}`) + '\n');
console.log('kubeconfig: jenkins/.secrets/kubeconfig (API server https://shippulse-control-plane:6443)');
console.log(sh('kubectl get nodes'));
