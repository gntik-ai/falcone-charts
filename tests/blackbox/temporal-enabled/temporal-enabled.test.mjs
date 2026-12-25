import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import test from 'node:test';
import {render, readYaml, run, umbrellaChart} from '../fixtures/blackbox.mjs';

const overlays = ['staging', 'staging-cluster', 'staging-argocd'];
const args = overlays.flatMap(n => ['-f', resolve(umbrellaChart, `values/${n}.yaml`)]);
if (process.env.FALCONE_TEMPORAL_IMAGE_OVERLAY) args.push('-f', process.env.FALCONE_TEMPORAL_IMAGE_OVERLAY);
const on = ['--set', 'temporal.enabled=true'];
const off = ['--set', 'temporal.enabled=false'];
const key = o => `${o.kind}/${o.metadata.namespace ?? ''}/${o.metadata.name}`;
const removed = o => o.metadata.labels?.['in-falcone.io/component'] === 'temporal'
  || o.metadata.labels?.['app.kubernetes.io/name'] === 'workflow-worker'
  || /alpha-proof-(flows|flows-rehearsal|python-functions)$/.test(o.metadata.name);

test('staging omits Temporal while explicitly enabling it restores every role and proof', () => {
  const enabled = render(umbrellaChart, [...args, ...on]);
  const disabled = render(umbrellaChart, args);
  const has = (kind, name) => enabled.objects.some(o => o.kind === kind && o.metadata.name === name);
  for (const role of ['frontend', 'history', 'matching', 'worker', 'web']) {
    for (const kind of ['Deployment', 'Service'])
      assert.ok(has(kind, `falcone-bbx-temporal-${role}`), `${kind}/${role}`);
  }
  for (const name of ['falcone-bbx-temporal-db-bootstrap', 'falcone-bbx-temporal-schema',
    'falcone-bbx-temporal-r1-upgrade-temporal-bootstrap', 'in-falcone-alpha-proof-flows',
    'in-falcone-alpha-proof-python-functions']) assert.ok(has('Job', name), name);
  assert.ok(has('Deployment', 'falcone-bbx-workflow-worker'));
  assert.equal(disabled.objects.some(removed), false);
  const named = (kind, name) => disabled.objects.find(o => o.kind === kind && o.metadata.name === name);
  const nativeName = 'in-falcone-alpha-proof-flows-native';
  const proof = named('Job', nativeName);
  assert.equal(proof.metadata.annotations['argocd.argoproj.io/hook'], 'PostSync');
  assert.ok(proof.spec.template.spec.containers[0].env.some(e => e.name === 'FUNCTIONS_KNATIVE_AVAILABLE' && e.value === 'false'));
  for (const kind of ['ServiceAccount', 'Role', 'RoleBinding']) assert.ok(named(kind, nativeName), kind);
  const labels = proof.spec.template.metadata.labels;
  assert.ok(named('NetworkPolicy', 'falcone-bbx-alpha-workflow-engine').spec.ingress.some(rule =>
    rule.ports.some(port => port.port === 8443) && rule.from.some(peer => {
      const selector = peer.podSelector?.matchLabels;
      return selector && Object.entries(selector).every(([key, value]) => labels[key] === value);
    })));
  for (const name of ['falcone-bbx-alpha-workflow-engine', 'falcone-bbx-alpha-workflow-worker', 'falcone-bbx-alpha-functions'])
    assert.ok(named('Deployment', name), name);
  assert.ok(named('Job', 'in-falcone-alpha-proof-seed'));
  const credentials = named('ExternalSecret', 'platform-temporal-credentials');
  assert.equal(credentials.spec.target.name, 'in-falcone-temporal');
  assert.deepEqual(credentials.spec.data.map(e => e.secretKey), ['username', 'password', 'database', 'visibility-database']);
  assert.deepEqual(credentials, enabled.objects.find(o => o.kind === 'ExternalSecret' && o.metadata.name === credentials.metadata.name));
  for (const o of disabled.objects.filter(o => o.kind === 'Deployment'))
    for (const c of o.spec.template.spec.containers.filter(c => ['control-plane', 'control-plane-executor'].includes(c.name)))
      assert.equal(c.env.some(e => e.name.startsWith('TEMPORAL_')), false);
  assert.ok(render(umbrellaChart).objects.some(o => o.kind === 'Deployment' && o.metadata.name === 'falcone-bbx-temporal-frontend'));
});

test('all Temporal switch tests tolerate a changed staging Argo CD image pin', {skip: !!process.env.FALCONE_TEMPORAL_IMAGE_OVERLAY}, () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'falcone-temporal-image-'));
  try {
    const changed = readYaml(resolve(umbrellaChart, 'values/staging-argocd.yaml'));
    changed.controlPlane.image.tag += '-issue148';
    const overlay = resolve(directory, 'staging-argocd.yaml');
    writeFileSync(overlay, JSON.stringify(changed));
    const childEnv = {...process.env, FALCONE_TEMPORAL_IMAGE_OVERLAY: overlay};
    delete childEnv.NODE_TEST_CONTEXT;
    const result = run(process.execPath, ['--test', import.meta.filename], {
      env: childEnv, timeout: 120_000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /# pass 4/);
    assert.match(result.stdout, /# skipped 1/);
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});

test('Temporal off removes only its resources, proofs and control-plane env; round trip is stable', () => {
  const enabled = render(umbrellaChart, [...args, ...on]);
  const disabled = render(umbrellaChart, [...args, ...off]);
  assert.equal(render(umbrellaChart, [...args, ...off, '--set', 'temporal.enabled=true']).text, enabled.text);
  assert.equal(disabled.objects.some(removed), false);
  assert.doesNotMatch(disabled.text, /name: TEMPORAL_|wait-for-temporal|falcone-bbx-temporal-(frontend|history|matching|worker|web)/);
  assert.deepEqual(disabled.objects.filter(o => o.metadata.name.endsWith('alpha-proof-flows-native')).map(o => o.kind).sort(),
    ['Job', 'Role', 'RoleBinding', 'ServiceAccount']);
  const expected = enabled.objects.filter(o => !removed(o));
  for (const o of expected) {
    if (o.kind !== 'Deployment') continue;
    for (const c of o.spec.template.spec.containers) {
      if (['control-plane', 'control-plane-executor'].includes(c.name))
        c.env = c.env.filter(e => !e.name.startsWith('TEMPORAL_'));
    }
  }
  const retained = disabled.objects.filter(o => !o.metadata.name.endsWith('alpha-proof-flows-native'));
  assert.deepEqual(new Map(retained.map(o => [key(o), o])), new Map(expected.map(o => [key(o), o])));
  for (const name of ['falcone-bbx-alpha-workflow-engine', 'falcone-bbx-alpha-workflow-worker', 'in-falcone-alpha-proof-seed'])
    assert.ok(disabled.objects.some(o => o.metadata.name === name), name);
  for (const term of ['in-falcone-temporal', 'temporal_visibility', 'platform-credentials', 'platform-temporal'])
    assert.ok(disabled.text.includes(term), term);
  const rehearsal = render(umbrellaChart, [...args, '--set', 'global.alphaProof.flowsRehearsal=true', ...off]);
  assert.equal(rehearsal.objects.some(o => /alpha-proof-(flows|flows-rehearsal|python-functions)$/.test(o.metadata.name)), false);
});

test('Temporal off requires the non-production native Workflow alpha and a boolean value', () => {
  for (const values of [[], [...args, '--set', 'global.alphaBootstrap.enabled=false'], [...args, '--set', 'global.environment=prod']]) {
    const result = run('helm', ['template', 'falcone-bbx', umbrellaChart, ...values, '--set', 'global.nativeWorkflowWorker.enabled=false', ...off]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /temporal.enabled=false requires the native Workflow alpha/);
  }
  const invalid = run('helm', ['template', 'falcone-bbx', umbrellaChart, '--set-string', 'temporal.enabled=false']);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /boolean/);
});

test('Temporal variables are omitted even from shared transport env without changing unrelated env', () => {
  const result = render(umbrellaChart, [...args, ...off,
    '--set', 'global.transportSecurity.enabled=true',
    '--set', 'global.transportSecurity.caSecretName=transport-ca',
    '--set', 'controlPlane.transportSecurityClient=true',
    '--set', 'controlPlaneExecutor.transportSecurityClient=true', '--set-json',
    'global.transportSecurity.env=[{"name":"TEMPORAL_ADDRESS","value":"unused:7233"},{"name":"KEEP_ENV","value":"kept"},{"name":"PGSSLMODE","value":"verify-full"},{"name":"PGSSLROOTCERT","value":"/etc/falcone/tls/ca.crt"}]']);
  for (const name of ['control-plane', 'control-plane-executor']) {
    const container = result.objects.filter(o => o.kind === 'Deployment')
      .flatMap(o => o.spec.template.spec.containers).find(c => c.name === name);
    assert.equal(container.env.some(e => e.name.startsWith('TEMPORAL_')), false);
    assert.ok(container.env.some(e => e.name === 'KEEP_ENV' && e.value === 'kept'));
  }
});
