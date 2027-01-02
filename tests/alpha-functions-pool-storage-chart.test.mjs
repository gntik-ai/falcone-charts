import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { render, run, umbrellaChart } from './blackbox/fixtures/blackbox.mjs';

const workerImage = 'docker.io/gntik/falcone-serverless-worker@sha256:0b9d362ad88fac3076c53014b748a6d7b67650748c5dc894e849dcdaf1ae018c';

test('pool CPU schema accepts decimal cores and whole millicores but rejects fractional millicores', () => {
  for (const value of ['4', '1.5', '0.5', '250m', '1m', '1.5m', '0.5m', '0', '-1']) {
    const result = run('helm', ['template', 'falcone-bbx', umbrellaChart,
      '--set-string', `global.functionsPoolsWorkerCpuLimit=${value}`]);
    if (['4', '1.5', '0.5', '250m', '1m'].includes(value)) {
      assert.equal(result.status, 0, `${value}: ${result.stderr}`);
    } else {
      assert.notEqual(result.status, 0, `${value} must fail schema validation`);
      assert.match(result.stderr, /functionsPoolsWorkerCpuLimit/);
    }
  }
});

function bytes(quantity) {
  if (quantity === undefined) return 0;
  const match = String(quantity).match(/^(\d+)(Ki|Mi|Gi|Ti)?$/);
  assert.ok(match, `unsupported storage quantity: ${quantity}`);
  return Number(match[1]) * ({ Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4 }[match[2]] ?? 1);
}

test('staging Functions pools run worker 0.2.8 with room for prepared components and a pod storage budget covering disk volumes', () => {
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
    if (worker.image !== workerImage) violations.push(`${name}: expected worker 0.2.8 image ${workerImage}, got ${worker.image}`);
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

const stagingArgs = ['staging', 'staging-argocd'].flatMap(name => [
  '-f', resolve(umbrellaChart, `values/${name}.yaml`),
]);

test('four-core preparation changes only named pool CPU limits and keeps every Functions worker and builder pinned', () => {
  const staging = render(umbrellaChart, stagingArgs);
  const changed = render(umbrellaChart, [...stagingArgs, '--set-string', 'global.functionsPoolsWorkerCpuLimit=3']);
  const workers = [];
  for (const object of staging.objects) {
    const pod = object.spec?.template?.spec;
    for (const container of [...(pod?.containers ?? []), ...(pod?.initContainers ?? [])]) {
      if (container.image?.includes('gntik/falcone-serverless-worker')) {
        workers.push(container);
        assert.equal(container.image, workerImage);
      }
    }
    if (object.kind !== 'Deployment' || !object.metadata.name.includes('alpha-functions')) continue;
    const worker = pod.containers.find(c => c.name === 'worker');
    const named = Boolean(object.metadata.labels?.['falcone.dev/functions-pool']);
    assert.deepEqual(worker.resources, named ? {
      requests: { cpu: '250m', memory: '1Gi', 'ephemeral-storage': '1Gi' },
      limits: { cpu: '4', memory: '3Gi', 'ephemeral-storage': '5Gi' },
    } : {
      requests: { cpu: '1', memory: '1Gi' },
      limits: { cpu: '2', memory: '1Gi' },
    });
    if (named) {
      assert.equal(object.spec.strategy.rollingUpdate.maxSurge, 1);
      const override = changed.objects.find(o => o.kind === 'Deployment' && o.metadata.name === object.metadata.name);
      const overriddenWorker = override.spec.template.spec.containers.find(c => c.name === 'worker');
      assert.equal(overriddenWorker.resources.limits.cpu, '3');
      overriddenWorker.resources.limits.cpu = '4';
    }
  }
  assert.ok(workers.length >= 2, 'both alpha and named workers must be checked');
  assert.doesNotMatch(staging.text, /compile_threads/);
  assert.doesNotMatch(changed.text, /compile_threads/);
  const controlPlane = staging.objects.find(o => o.kind === 'Deployment' && o.metadata.name === 'falcone-bbx-control-plane')
    .spec.template.spec.containers.find(c => c.name === 'control-plane');
  assert.equal(controlPlane.env.find(e => e.name === 'FUNCTIONS_BUILDER_IMAGE').value,
    'ghcr.io/gntik-ai/falcone-function-builder@sha256:63c2ef2f9ee4f6efe2f3da5885b53372a513ab02c5aa5ee725b3230a8948cffa');
  assert.deepEqual(changed.objects, staging.objects, 'CPU override reaches only named pool workers, preserving alpha configuration and all other fields');
});

test('pool CPU setting has no effect on default or production renders', () => {
  for (const args of [[], ['-f', resolve(umbrellaChart, 'values/prod.yaml')]]) {
    assert.equal(render(umbrellaChart, [...args, '--set-string', 'global.functionsPoolsWorkerCpuLimit=3']).text,
      render(umbrellaChart, args).text);
  }
});
