import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import test from 'node:test';
import {render, run, sha256, umbrellaChart} from '../fixtures/blackbox.mjs';

const overlays = ['staging', 'staging-cluster', 'staging-argocd'];
const args = overlays.flatMap(n => ['-f', resolve(umbrellaChart, `values/${n}.yaml`)]);
const off = ['--set', 'temporal.enabled=false'];
const key = o => `${o.kind}/${o.metadata.namespace ?? ''}/${o.metadata.name}`;
const removed = o => o.metadata.labels?.['in-falcone.io/component'] === 'temporal'
  || o.metadata.labels?.['app.kubernetes.io/name'] === 'workflow-worker'
  || /alpha-proof-(flows|flows-rehearsal|python-functions)$/.test(o.metadata.name);

test('default and cumulative staging renders remain byte-identical to main', () => {
  // Baseline before the native proof, Helm 4.1.4, same release/namespace.
  const hashes = JSON.parse(readFileSync(new URL('./main-render-hashes.json', import.meta.url)));
  for (let i = 0; i <= overlays.length; i++) {
    const values = args.slice(0, i * 2);
    assert.equal(sha256(render(umbrellaChart, values).text), hashes[i]);
  }
});

test('Temporal off removes only its resources, proofs and control-plane env; round trip is stable', () => {
  const enabled = render(umbrellaChart, args);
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
    const result = run('helm', ['template', 'falcone-bbx', umbrellaChart, ...values, ...off]);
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
