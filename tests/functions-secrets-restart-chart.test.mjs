// #206: named Functions pools read workspace secrets and restarts stay free of slow or refused calls.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { render, run, assertSuccess, umbrellaChart } from './blackbox/fixtures/blackbox.mjs';

const args = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(n => ['-f', resolve(umbrellaChart, `values/${n}.yaml`)]);
const staging = render(umbrellaChart, args);
const withoutPools = render(umbrellaChart, [...args, '--set-json', 'global.functionsPools=[]']);
const find = (rendered, kind, name) => rendered.objects.find(o => o.kind === kind && o.metadata.name === `falcone-bbx-${name}`);
const controlPlane = rendered => find(rendered, 'Deployment', 'control-plane').spec.template.spec.containers.find(c => c.name === 'control-plane');
const engine = rendered => find(rendered, 'Deployment', 'alpha-workflow-engine').spec.template.spec;
const pool = 'alpha-functions-pool-beta';

test('staging pins worker 0.2.5 and its builder by digest, without a tag', () => {
  const worker = find(staging, 'Deployment', pool).spec.template.spec.containers.find(c => c.name === 'worker');
  assert.equal(worker.image, 'docker.io/gntik/falcone-serverless-worker@sha256:99a59d3db5505082e470ea1d967bccf64598a98b8d34609758517a05b95cdffd');
  assert.equal(controlPlane(staging).env.find(e => e.name === 'FUNCTIONS_BUILDER_IMAGE').value,
    'ghcr.io/gntik-ai/falcone-function-builder@sha256:7e232f13a1a12658a09d8d44044845a0957f4d600ee91bca8fbf5f3655d283b6');
});

test('the secrets route is a ClusterIP Service of its own, on the control plane pods only', () => {
  const service = find(staging, 'Service', 'control-plane-secrets');
  assert.equal(service.spec.type, 'ClusterIP');
  assert.deepEqual(service.spec.ports, [{ name: 'secret-grant', port: 8096, targetPort: 'secret-grant', protocol: 'TCP' }]);
  const selected = staging.objects.filter(o => o.kind === 'Deployment' && Object.entries(service.spec.selector)
    .every(([k, v]) => o.spec.template.metadata.labels?.[k] === v)).map(o => o.metadata.name);
  assert.deepEqual(selected, ['falcone-bbx-control-plane']);
  assert.deepEqual(controlPlane(staging).ports.filter(p => p.containerPort === 8096),
    [{ name: 'secret-grant', containerPort: 8096, protocol: 'TCP' }]);
  const env = Object.fromEntries(controlPlane(staging).env.map(e => [e.name, e.value]));
  assert.equal(env.FUNCTIONS_SECRET_GRANT_PORT, '8096');
  assert.equal(env.FUNCTION_EGRESS_ENABLED, 'true');
  // The public Service is as without pools, and nothing else in the render leads to the new one.
  assert.deepEqual(find(staging, 'Service', 'control-plane'), find(withoutPools, 'Service', 'control-plane'));
  const others = staging.objects.filter(o => o !== service && !o.metadata.name.includes('alpha-functions-pools-scripts'));
  assert.doesNotMatch(JSON.stringify(others), /control-plane-secrets/);
  assert.equal(staging.objects.some(o => ['Ingress', 'Route'].includes(o.kind) && JSON.stringify(o).includes('8096')), false);
});

test('only named pools may call 8096, and no new policy limits ingress to the control plane', () => {
  const labels = find(staging, 'Deployment', 'control-plane').spec.template.metadata.labels;
  const limiting = staging.objects.filter(o => o.kind === 'NetworkPolicy' && (o.metadata.namespace ?? 'falcone-bbx') === 'falcone-bbx'
    && (o.spec.policyTypes ?? ['Ingress']).includes('Ingress')
    && Object.entries(o.spec.podSelector.matchLabels ?? {}).every(([k, v]) => labels[k] === v));
  assert.deepEqual(limiting, []);
  const opening = staging.objects.filter(o => o.kind === 'NetworkPolicy' && JSON.stringify(o.spec).includes('8096'));
  assert.deepEqual(opening.map(o => o.metadata.name), [`falcone-bbx-${pool}`]);
});

test('the generated worker.toml of a named pool has both new keys; the alpha pool has neither', async () => {
  const data = (kind, name) => staging.objects.find(o => o.kind === kind && o.metadata.name === name).data;
  const settings = JSON.parse(data('ConfigMap', 'in-falcone-alpha-functions-settings')['settings.json']);
  const ids = JSON.parse(data('ConfigMap', `in-falcone-${pool}-ids`)['ids.json']);
  const directory = mkdtempSync(join(tmpdir(), 'pool-toml-'));
  try {
    // The scripts as the pod mounts them.
    const scripts = data('ConfigMap', 'in-falcone-alpha-functions-pools-scripts');
    const volume = find(staging, 'Deployment', pool).spec.template.spec.volumes.find(v => v.name === 'pool-scripts');
    for (const { key, path } of volume.configMap.items) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      writeFileSync(join(directory, path), scripts[key]);
    }
    const { poolConfiguration } = await import(pathToFileURL(join(directory, 'alpha-functions-pools/configure.mjs')));
    const publicPem = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' });
    const file = join(directory, 'worker.toml');
    writeFileSync(file, poolConfiguration(ids, settings, publicPem).worker);
    const parsed = run('python3', ['-c', 'import json,sys,tomllib; print(json.dumps(tomllib.load(open(sys.argv[1],"rb"))))', file]);
    assertSuccess(parsed, 'worker.toml parses');
    const toml = JSON.parse(parsed.stdout);
    const service = find(staging, 'Service', 'control-plane-secrets');
    assert.equal(toml.secrets_endpoint, `http://${service.metadata.name}.falcone-bbx.svc.cluster.local:8096/v1/internal/host-secrets`);
    assert.equal(toml.ready_after_prepare_ms, 480000);
    assert.equal(toml.pool_id, 'falcone-staging-python-pool-beta');
    const { configuration, artifactDigest } = await import(pathToFileURL(join(directory, 'alpha-functions/configure.mjs')));
    const alpha = configuration({ ...ids, functions: [{ functionId: 'fn', artifactDigest }] }, settings, publicPem).worker;
    assert.doesNotMatch(alpha, /secrets_endpoint|ready_after_prepare_ms/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a named pool has 900s to progress, more than it may spend preparing', () => {
  assert.equal(find(staging, 'Deployment', pool).spec.progressDeadlineSeconds, 900);
  assert.equal(find(staging, 'Deployment', 'alpha-functions').spec.progressDeadlineSeconds, undefined);
});

test('with two engine copies both engine containers drain for 10s within 45s', () => {
  const pod = engine(staging);
  assert.equal(pod.terminationGracePeriodSeconds, 45);
  assert.deepEqual(pod.containers.map(c => [c.name, c.lifecycle]), ['engine', 'tls-terminator']
    .map(name => [name, { preStop: { sleep: { seconds: 10 } } }]));
});

test('one engine copy, or no named pool, renders the engine without a drain', () => {
  for (const rendered of [render(umbrellaChart, [...args, '--set', 'global.alphaWorkflow.engineReplicas=1']), withoutPools]) {
    const pod = engine(rendered);
    assert.equal(pod.terminationGracePeriodSeconds, undefined);
    assert.equal(pod.containers.some(c => c.lifecycle), false);
  }
});

test('without named pools there is no secrets Service, port or setting', () => {
  assert.doesNotMatch(withoutPools.text, /8096|FUNCTIONS_SECRET_GRANT_PORT|FUNCTION_EGRESS_ENABLED|control-plane-secrets/);
});
