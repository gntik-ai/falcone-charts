import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { render, umbrellaChart } from './blackbox/fixtures/blackbox.mjs';

test('Alpha and Beta Functions pods wait for the first component-sync round before becoming ready', () => {
  const { objects } = render(umbrellaChart, ['staging', 'staging-argocd'].flatMap(name => [
    '-f', resolve(umbrellaChart, `values/${name}.yaml`),
  ]));
  const deployments = objects.filter(object => object.kind === 'Deployment');
  const alpha = deployments.find(object => object.metadata.name === 'falcone-bbx-alpha-functions');
  const pools = deployments.filter(object => object.metadata.labels?.['falcone.dev/functions-pool']);
  assert.ok(alpha, 'the Alpha Functions Deployment must be rendered');
  assert.ok(pools.length > 0, 'at least one Beta Functions pool must be rendered');

  const violations = [];
  for (const deployment of [alpha, ...pools]) {
    const name = deployment.metadata.name;
    const pod = deployment.spec.template.spec;
    const sync = [...(pod.initContainers ?? []), ...pod.containers]
      .find(container => container.name === 'component-sync');
    const worker = pod.containers.find(container => container.name === 'worker');
    assert.ok(sync, `${name}: component-sync must exist`);
    assert.ok(worker, `${name}: worker must exist`);
    assert.ok(sync.command.includes('--sync'), `${name}: component-sync must run the sync loop`);

    if (!sync.readinessProbe?.exec?.command?.length) {
      violations.push(`${name}: component-sync needs an exec readinessProbe checking its first-round marker; otherwise the pod becomes ready while Functions artifacts are unavailable (REVISION_STARTING)`);
    }
    if (sync.readinessProbe?.periodSeconds !== 2) {
      violations.push(`${name}: component-sync readinessProbe must poll every 2 seconds`);
    }
    // #206: a named pool's worker waits for the first download; the Alpha pool keeps no startupProbe (#192).
    if (pools.includes(deployment)) {
      assert.deepEqual(sync.startupProbe, { exec: sync.readinessProbe.exec, periodSeconds: 2, failureThreshold: 60 }, name);
      assert.equal(sync.restartPolicy, 'Always', `${name}: only a sidecar's startupProbe holds back the worker`);
      assert.ok(pod.initContainers.includes(sync), `${name}: component-sync must start before the worker`);
    } else if (sync.startupProbe) {
      violations.push(`${name}: component-sync must not have a startupProbe that delays worker startup`);
    }
    for (const [probeName, budget] of [['startupProbe', 600], ['readinessProbe', 30]]) {
      const probe = worker[probeName];
      if (probe?.periodSeconds !== 2) {
        violations.push(`${name}: worker ${probeName} must poll every 2 seconds so a restart fits the call wait`);
      }
      if (probe?.periodSeconds * probe?.failureThreshold !== budget) {
        violations.push(`${name}: worker ${probeName} must retain its ${budget}-second failure budget`);
      }
    }
  }
  assert.deepEqual(violations, [], 'Functions readiness must wait for initial artifact synchronization and promptly notice worker recovery');
});
