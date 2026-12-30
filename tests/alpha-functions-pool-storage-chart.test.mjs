import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { render, umbrellaChart } from './blackbox/fixtures/blackbox.mjs';

const workerImage = 'docker.io/gntik/falcone-serverless-worker@sha256:682acd240806ace76b2bdc13715d4a7f043742b36346856b24f4f02432889af1';

function bytes(quantity) {
  if (quantity === undefined) return 0;
  const match = String(quantity).match(/^(\d+)(Ki|Mi|Gi|Ti)?$/);
  assert.ok(match, `unsupported storage quantity: ${quantity}`);
  return Number(match[1]) * ({ Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4 }[match[2]] ?? 1);
}

test('staging Functions pools run worker 0.2.6 with room for prepared components and a pod storage budget covering disk volumes', () => {
  const { objects } = render(umbrellaChart, ['staging', 'staging-argocd'].flatMap(name => [
    '-f', resolve(umbrellaChart, `values/${name}.yaml`),
  ]));
  const pools = objects.filter(object => object.kind === 'Deployment'
    && object.metadata.labels?.['falcone.dev/functions-pool']);
  assert.ok(pools.length > 0, 'staging must render at least one Functions pool Deployment');

  const violations = [];
  for (const deployment of pools) {
    const name = deployment.metadata.name;
    const pod = deployment.spec.template.spec;
    const worker = pod.containers.find(container => container.name === 'worker');
    assert.ok(worker, `${name}: worker container must exist`);
    const cache = pod.volumes.find(volume => volume.name === 'cache');
    assert.ok(cache?.emptyDir, `${name}: cache emptyDir must exist`);
    if (worker.image !== workerImage) violations.push(`${name}: expected worker 0.2.6 image ${workerImage}, got ${worker.image}`);
    if (bytes(cache.emptyDir.sizeLimit) !== bytes('4Gi')) violations.push(`${name}: expected cache sizeLimit 4Gi, got ${cache.emptyDir.sizeLimit}`);
    for (const [kind, expected] of [['requests', '1Gi'], ['limits', '5Gi']]) {
      const actual = worker.resources?.[kind]?.['ephemeral-storage'];
      if (bytes(actual) !== bytes(expected)) violations.push(`${name}: expected worker ephemeral-storage ${kind} ${expected}, got ${actual ?? 'unset'}`);
    }

    // Memory-backed emptyDirs do not consume the pod's ephemeral-storage budget.
    const diskBytes = pod.volumes.filter(volume => volume.emptyDir && volume.emptyDir.medium !== 'Memory')
      .reduce((sum, volume) => {
        assert.ok(volume.emptyDir.sizeLimit, `${name}/${volume.name}: disk emptyDir must have a sizeLimit`);
        return sum + bytes(volume.emptyDir.sizeLimit);
      }, 0);
    const limitBytes = [...pod.containers, ...(pod.initContainers ?? [])]
      .reduce((sum, container) => sum + bytes(container.resources?.limits?.['ephemeral-storage']), 0);
    if (limitBytes < diskBytes) violations.push(`${name}: pod ephemeral-storage limits (${limitBytes} bytes) must cover disk-backed emptyDir sizeLimits (${diskBytes} bytes), or kubelet evicts the pod before its cache fills`);
  }
  assert.deepEqual(violations, [], 'Functions pools must prepare components without first-call compilation or premature storage eviction');
});
