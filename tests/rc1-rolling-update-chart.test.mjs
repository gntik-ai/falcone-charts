import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { render, run, assertFailure, umbrellaChart, sha256 } from './blackbox/fixtures/blackbox.mjs';

const stagingArgs = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(n =>
  ['-f', resolve(umbrellaChart, `values/${n}.yaml`)]);
const defaultArgs = ['--set', 'global.functionsPublicDomainRoot=installation.example', '--set', 'global.alphaBootstrap.enabled=true', '--set', 'global.alphaFunctions.enabled=true',
  '--set', 'global.nativeWorkflowWorker.enabled=true', '--set-json',
  'global.functionsPools=[{"name":"beta","tenantId":"tenant","workspaceId":"workspace"},{"name":"other","tenantId":"tenant","workspaceId":"other"}]'];
const rollback = ['--set', 'global.alphaWorkflow.engineReplicas=1', '--set', 'global.nativeWorkflowWorker.replicas=1'];
const rolling = { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 0, maxSurge: 1 } };
const original = JSON.parse(readFileSync(new URL('./fixtures/rc1-rollout/unchanged-staging.json', import.meta.url)));
const find = (r, kind, suffix) => {
  const o = r.objects.find(o => o.kind === kind && o.metadata.name === `falcone-bbx-${suffix}`);
  assert.ok(o, `${kind}/${suffix}`);
  return o;
};

for (const [profile, args] of [['defaults with components enabled', defaultArgs], ['staging', stagingArgs]]) {
  const current = render(umbrellaChart, args);
  const single = render(umbrellaChart, [...args, ...rollback]);

  test(`${profile}: engine and native worker roll with spare capacity and soft node preference`, () => {
    for (const suffix of ['alpha-workflow-engine', 'native-workflow-worker']) {
      const d = find(current, 'Deployment', suffix);
      assert.equal(d.spec.replicas, 2);
      assert.deepEqual(d.spec.strategy, rolling);
      const anti = d.spec.template.spec.affinity.podAntiAffinity;
      assert.equal(anti.requiredDuringSchedulingIgnoredDuringExecution, undefined);
      assert.equal(anti.preferredDuringSchedulingIgnoredDuringExecution.length, 1);
      const preference = anti.preferredDuringSchedulingIgnoredDuringExecution[0];
      assert.equal(preference.weight, 100);
      assert.equal(preference.podAffinityTerm.topologyKey, 'kubernetes.io/hostname');
      assert.deepEqual(preference.podAffinityTerm.labelSelector, d.spec.selector);
      const pdb = find(current, 'PodDisruptionBudget', suffix);
      assert.equal(pdb.spec.minAvailable, 1);
      assert.deepEqual(pdb.spec.selector, d.spec.selector);
      const old = find(single, 'Deployment', suffix);
      assert.equal(old.spec.replicas, 1);
      assert.deepEqual(old.spec.strategy, { type: 'Recreate' });
      assert.equal(old.spec.template.spec.affinity, undefined);
      assert.equal(single.objects.some(o => o.kind === 'PodDisruptionBudget' && o.metadata.name === d.metadata.name), false);
      assert.deepEqual(d.spec.template.spec.containers.map(c => c.resources), old.spec.template.spec.containers.map(c => c.resources));
    }
    const budget = r => Number(find(r, 'Deployment', 'alpha-workflow-engine').spec.template.spec.containers[0].env.find(e => e.name === 'FW_DB_BUDGET_TOTAL').value);
    assert.equal(budget(current), 3 * 10 + 2 + 2);
    assert.equal(budget(single), 14);
    const nativePod = r => find(r, 'Deployment', 'native-workflow-worker').spec.template.spec;
    assert.equal(nativePod(current).containers[0].env.find(e => e.name === 'NATIVE_WORKER_GRACE_MS').value, '90000');
    assert.equal(nativePod(current).terminationGracePeriodSeconds, 105);
    assert.equal(nativePod(single).containers[0].env.find(e => e.name === 'NATIVE_WORKER_GRACE_MS').value, '60000');
    assert.equal(nativePod(single).terminationGracePeriodSeconds, 75);
  });

  test(`${profile}: all named Functions pools keep readiness and drain worker and relay`, () => {
    const pools = current.objects.filter(o => o.kind === 'Deployment' && o.metadata.name.includes('alpha-functions-pool-'));
    assert.ok(pools.length > 0);
    for (const d of pools) {
      assert.equal(d.spec.replicas, 1);
      assert.deepEqual(d.spec.strategy, rolling);
      const pod = d.spec.template.spec;
      const worker = pod.containers.find(c => c.name === 'worker');
      const relay = pod.initContainers.find(c => c.name === 'tls-relay');
      assert.deepEqual(worker.lifecycle.preStop, { sleep: { seconds: 70 } });
      assert.deepEqual(relay.lifecycle.preStop.exec.command, ['node', '-e', 'setTimeout(() => {}, 70000)']);
      assert.equal(relay.restartPolicy, 'Always');
      // Native sidecars stop after the main worker; both hooks consume the pod's grace period.
      assert.ok(worker.lifecycle.preStop.sleep.seconds > 60);
      assert.ok(pod.terminationGracePeriodSeconds > 70 + 70);
      assert.equal(worker.readinessProbe.httpGet.path, '/readyz');
      assert.equal(worker.startupProbe.httpGet.path, '/startupz');
      assert.deepEqual(pod.initContainers.find(c => c.name === 'component-sync').readinessProbe.exec.command,
        ['test', '-f', '/var/lib/falcone/artifacts/.sync-ready']);
      const before = single.objects.find(o => o.kind === 'Deployment' && o.metadata.name === d.metadata.name);
      assert.deepEqual(d, before, 'engine/worker rollback leaves named pool rollout enabled');
    }
  });

  test(`${profile}: legacy worker and original alpha Functions objects remain byte identical across replica settings`, () => {
    const documents = r => r.text.split(/^---\n/m).filter(d =>
      d.startsWith('# Source: in-falcone/templates/alpha-functions.yaml\n') ||
      (d.startsWith('# Source: in-falcone/templates/alpha-workflow.yaml\n') && d.split('\n').includes('  name: falcone-bbx-alpha-workflow-worker')));
    assert.deepEqual(documents(current), documents(single));
    if (profile === 'staging') {
      const hashes = Object.fromEntries(documents(current).map(raw => {
        const kind = raw.match(/^kind: (.+)$/m)[1];
        const name = raw.match(/^  name: (.+)$/m)[1];
        // #206 moves the alpha pool to worker 0.2.5; only that reference may differ from the recorded bytes.
        return [`${kind}/${name}`, sha256(raw.replaceAll('99a59d3db5505082e470ea1d967bccf64598a98b8d34609758517a05b95cdffd', '4ff5fd476885e10de0ccc4cfce266db100a8854b6121d2adfeb29b766dc16630'))];
      }));
      assert.deepEqual(hashes, original, 'raw rendered document hashes captured before #204');
    }
  });
}

test('disabled chart defaults render without workflow budgets or deployments', () => {
  const defaults = render(umbrellaChart);
  assert.equal(defaults.objects.some(o => /alpha-workflow|native-workflow-worker/.test(o.metadata?.name)), false);
});

test('replica values outside the supported rollback and HA settings are refused', () => {
  for (const key of ['global.alphaWorkflow.engineReplicas', 'global.nativeWorkflowWorker.replicas']) {
    for (const value of ['0', '3', '1.5']) {
      assertFailure(run('helm', ['template', 'falcone-bbx', umbrellaChart, '--set', `${key}=${value}`]), `${key}=${value}`);
    }
  }
});
