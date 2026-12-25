import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {resolve} from 'node:path';
import {readFileSync} from 'node:fs';
import {identity, prepare} from '../../../charts/in-falcone/files/alpha-proof/identity.mjs';
import {cli, launch, managedApi} from '../../../charts/in-falcone/files/alpha-proof/runner.mjs';
import {authenticate} from '../../../charts/in-falcone/files/alpha-proof/auth.mjs';
import {render, run, combined, assertFailure, umbrellaChart, workloadPodSpecs} from '../fixtures/blackbox.mjs';
const args = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(n => ['-f', resolve(umbrellaChart, `values/${n}.yaml`)]).concat(['--set', 'temporal.enabled=true']);
const {objects, text} = render(umbrellaChart, args);
const rehearsalRender = render(umbrellaChart, [...args, '--set', 'global.alphaProof.flowsRehearsal=true']);
const proofView = objects => {
  const named = (kind, name) => objects.find(o => o.kind === kind && o.metadata.name === name);
  const job = journey => named('Job', `in-falcone-alpha-proof-${journey}`);
  const env = journey => Object.fromEntries(job(journey).spec.template.spec.containers[0].env.map(e => [e.name, e.value ?? e.valueFrom]));
  return {named, job, env};
};
const {named, job, env} = proofView(objects);
const phase = o => o.metadata.annotations?.['argocd.argoproj.io/hook'] ?? 'Sync';
const wave = o => Number(o.metadata.annotations?.['argocd.argoproj.io/sync-wave'] ?? 0);
const journeys = ['seed', 'flows', 'python-functions'];

const executorPod = rendered => rendered.find(o => o.kind === 'Deployment'
  && o.spec.template.spec.containers.some(c => c.name === 'control-plane-executor')).spec.template.spec;
const executorEnv = rendered => executorPod(rendered).containers.find(c => c.name === 'control-plane-executor').env ?? [];

test('Temporal off runs the native flows proof with flows mounts, identity and access', () => {
  const disabled = render(umbrellaChart, [...args, '--set', 'temporal.enabled=false']);
  const native = proofView(disabled.objects);
  const proof = native.job('flows-native');
  const name = proof.metadata.name;
  assert.equal(phase(proof), 'PostSync');
  assert.equal(wave(proof), 7);
  assert.deepEqual(proof.metadata.annotations, job('flows').metadata.annotations);
  const pod = proof.spec.template.spec;
  const container = pod.containers[0];
  assert.deepEqual({...proof.spec, template: null}, {...job('flows').spec, template: null});
  assert.deepEqual(proof.spec.template.metadata, job('flows').spec.template.metadata);
  assert.deepEqual({...pod, serviceAccountName: 'flows', containers: []},
    {...job('flows').spec.template.spec, serviceAccountName: 'flows', containers: []});
  assert.deepEqual(container.args, ['--import', '/settings/identity.mjs', '/settings/runner.mjs', 'run', 'flows-native']);
  assert.deepEqual({...container, name: 'flows', args: [], env: []},
    {...job('flows').spec.template.spec.containers[0], args: [], env: []});
  assert.deepEqual(native.env('flows-native'), {...env('flows'),
    FALCONE_PROOF_JOURNEY: 'flows-native',
    ALPHA_PROOF_EVIDENCE_CONFIGMAP: 'alpha-proof-flows-native-$(ALPHA_PROOF_RUN_ID)',
    FUNCTIONS_KNATIVE_AVAILABLE: 'false',
  });
  assert.doesNotMatch(JSON.stringify(pod), /TEMPORAL_/);
  assert.equal(pod.serviceAccountName, name);
  assert.ok(native.named('ServiceAccount', name));
  assert.deepEqual(native.named('Role', name).rules, named('Role', job('flows').metadata.name).rules);
  assert.deepEqual(native.named('RoleBinding', name).roleRef, {apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name});
  assert.deepEqual(native.named('RoleBinding', name).subjects, [{kind: 'ServiceAccount', name, namespace: 'falcone-bbx'}]);
  assert.deepEqual(native.named('NetworkPolicy', 'falcone-bbx-alpha-workflow-engine'),
    named('NetworkPolicy', 'falcone-bbx-alpha-workflow-engine'));
  for (const journey of ['flows', 'python-functions']) assert.equal(native.job(journey), undefined);
  const available = proofView(render(umbrellaChart, [...args, '--set', 'temporal.enabled=false',
    '--set', 'global.alphaProof.knativeAvailable=true']).objects);
  assert.equal(available.env('flows-native').FUNCTIONS_KNATIVE_AVAILABLE, 'true');
  const enabled = proofView(render(umbrellaChart, [...args, '--set', 'temporal.enabled=true']).objects);
  assert.equal(enabled.job('flows-native'), undefined);
  for (const journey of journeys) assert.deepEqual(enabled.job(journey), job(journey));
  assert.equal(job('flows-native'), undefined);
  const noFunctions = render(umbrellaChart, [...args, '--set', 'temporal.enabled=false',
    '--set', 'global.alphaFunctions.enabled=false', '--set', 'global.functionBuilds.enabled=false',
    '--set-json', 'global.functionsPools=[]']);
  assert.equal(noFunctions.objects.some(o => o.metadata.name === name), false);
});

test('flows rehearsal is a replaceable plain opt-in Job with the flows environment and identity permissions', () => {
  const {objects} = rehearsalRender;
  const {named, job, env} = proofView(objects);
  const rehearsal = job('flows-rehearsal');
  const name = rehearsal.metadata.name;
  assert.deepEqual(rehearsal.metadata.annotations, {
    'argocd.argoproj.io/sync-wave': '6',
    'argocd.argoproj.io/sync-options': 'Force=true,Replace=true',
  });
  assert.equal(rehearsal.spec.backoffLimit, 0);
  assert.equal(rehearsal.spec.activeDeadlineSeconds, job('flows').spec.activeDeadlineSeconds);
  const pod = rehearsal.spec.template.spec;
  assert.equal(pod.serviceAccountName, name);
  assert.deepEqual(rehearsal.spec.template.metadata.labels, job('flows').spec.template.metadata.labels);
  const ingress = named('NetworkPolicy', 'falcone-bbx-alpha-workflow-engine').spec.ingress;
  assert.ok(ingress.some(rule => rule.ports.some(port => port.port === 8443)
    && rule.from.some(peer => peer.podSelector?.matchLabels?.['falcone.dev/alpha-proof'] === rehearsal.spec.template.metadata.labels['falcone.dev/alpha-proof'])));
  assert.deepEqual({...pod, serviceAccountName: 'flows', containers: []},
    {...job('flows').spec.template.spec, serviceAccountName: 'flows', containers: []});
  const container = pod.containers[0];
  assert.deepEqual(container.args, ['--import', '/settings/identity.mjs', '/settings/runner.mjs', 'run', 'flows-rehearsal']);
  assert.deepEqual(env('flows-rehearsal'), {...env('flows'),
    FALCONE_PROOF_JOURNEY: 'flows-rehearsal',
    ALPHA_PROOF_EVIDENCE_CONFIGMAP: 'alpha-proof-flows-rehearsal-$(ALPHA_PROOF_RUN_ID)',
  });
  assert.deepEqual({...container, name: 'flows', args: [], env: []},
    {...job('flows').spec.template.spec.containers[0], args: [], env: []});
  assert.ok(named('ServiceAccount', name));
  assert.deepEqual(named('Role', name).rules, named('Role', 'in-falcone-alpha-proof-flows').rules);
  assert.deepEqual(named('RoleBinding', name).roleRef, {apiGroup: 'rbac.authorization.k8s.io', kind: 'Role', name});
  assert.deepEqual(named('RoleBinding', name).subjects, [{kind: 'ServiceAccount', name, namespace: 'falcone-bbx'}]);
  assert.deepEqual(objects.filter(o => o.metadata.annotations?.['argocd.argoproj.io/sync-options'] === 'Force=true,Replace=true'), [rehearsal]);
  assert.doesNotMatch(JSON.stringify(pod), /clientSecret":|-----BEGIN .*PRIVATE KEY-----/);
});

test('rehearsal mounts exist independently of the seed, except selected credentials', () => {
  const {objects} = rehearsalRender;
  const {named, job} = proofView(objects);
  const pod = job('flows-rehearsal').spec.template.spec;
  for (const volume of pod.volumes) {
    if (!volume.secret && !volume.configMap) continue;
    const name = volume.secret?.secretName ?? volume.configMap.name;
    if (name === 'in-falcone-openbao-client-ca') {
      const bootstrap = named('Job', 'openbao-tls-bootstrap');
      assert.ok(bootstrap.spec.template.spec.containers.some(c => c.env?.some(e => e.name === 'CLIENT_CA_SECRET' && e.value === name)));
      continue; // Existing installation CA, created by TLS bootstrap before the seed.
    }
    const source = objects.find(o => (o.kind === 'ConfigMap' && o.metadata.name === name)
      || (o.kind === 'Secret' && o.metadata.name === name)
      || (o.kind === 'ExternalSecret' && o.spec.target?.name === name)
      || (o.kind === 'Certificate' && o.spec.secretName === name));
    assert.ok(source, name);
    assert.equal(source.metadata.annotations?.['argocd.argoproj.io/hook'], undefined, name);
    assert.ok(wave(source) < 5 || source.metadata.name === 'alpha-proof-credentials', name);
  }
});

test('rehearsal is opt-in and does not change any existing proof Job or Python gate', () => {
  assert.equal(objects.some(o => o.metadata.name.includes('flows-rehearsal')), false,
    'staging must omit the rehearsal Job and its ServiceAccount, Role and RoleBinding');
  for (const journey of journeys) {
    assert.deepEqual(job(journey), rehearsalRender.objects.find(o => o.kind === 'Job' && o.metadata.name === job(journey).metadata.name));
  }
  assert.deepEqual(rehearsalRender.objects.filter(o => !o.metadata.name.includes('flows-rehearsal')), objects);
  for (const base of [[], ['-f', resolve(umbrellaChart, 'values/prod.yaml')],
    ['-f', resolve(umbrellaChart, 'values/staging.yaml')]]) {
    assert.equal(render(umbrellaChart, base).objects.some(o => o.metadata.name.includes('flows-rehearsal')), false);
  }
  const invalid = run('helm', ['template', 'falcone-bbx', umbrellaChart, ...args,
    '--set-string', 'global.alphaProof.flowsRehearsal=true']);
  assertFailure(invalid, 'non-boolean flowsRehearsal');
  assert.match(combined(invalid), /flowsRehearsal/);
  assert.match(combined(invalid), /boolean/);
});

test('executor accepts proof operators with only the two Functions alpha scope settings', () => {
  const bindings = executorEnv(objects);
  assert.deepEqual(bindings.filter(e => ['FUNCTIONS_INSTALLATION_SCOPE', 'ALPHA_PROOF_SCOPE'].includes(e.name)), [
    {name: 'FUNCTIONS_INSTALLATION_SCOPE', value: 'non-production'},
    {name: 'ALPHA_PROOF_SCOPE', value: 'falcone-staging'},
  ]);
  assert.equal(bindings.some(e => /^(FUNCTIONS_NATIVE_|NATIVE_)/.test(e.name)), false);
  const pod = executorPod(objects);
  assert.doesNotMatch(JSON.stringify(pod.volumes), /alpha-proof-ids|alpha-functions-component-signer/);
  for (const container of [...(pod.initContainers ?? []), ...pod.containers])
    assert.doesNotMatch(JSON.stringify(container.volumeMounts ?? []), /alpha-ids|alpha-component/);
});

test('seed is wave 5 after control plane and before both alphas; proofs wait for health', () => {
  assert.equal(phase(job('seed')), 'Sync');
  assert.equal(wave(job('seed')), 5);
  for (const component of ['control-plane', 'control-plane-executor']) {
    const cp = objects.find(o => o.kind === 'Deployment' && o.spec.template.spec.containers.some(c => c.name === component));
    assert.ok(wave(cp) < 5);
  }
  for (const name of ['falcone-bbx-alpha-workflow-engine','falcone-bbx-alpha-workflow-worker','falcone-bbx-alpha-functions']) {
    assert.equal(wave(named('Deployment', name)), 6);
  }
  assert.equal(wave(job('flows')), 7);
  assert.equal(wave(job('python-functions')), 8);
  for (const name of ['flows','python-functions']) {
    assert.equal(phase(job(name)), 'PostSync');
    assert.ok(wave(job(name)) > 6);
  }
});

test('Knative availability is a quoted boolean on only the Python proof, with no Knative resources', () => {
  const consumers = resources => workloadPodSpecs(resources).flatMap(({object, podSpec}) =>
    [...(podSpec.initContainers ?? []), ...(podSpec.containers ?? [])].flatMap(container =>
      (container.env ?? []).filter(e => e.name === 'FUNCTIONS_KNATIVE_AVAILABLE')
        .map(e => ({kind: object.kind, name: object.metadata.name, container: container.name, value: e.value}))));
  const expected = value => [{kind: 'Job', name: job('python-functions').metadata.name,
    container: job('python-functions').spec.template.spec.containers[0].name, value}];
  assert.deepEqual(consumers(objects), expected('false'));
  const enabled = render(umbrellaChart, [...args, '--set', 'global.alphaProof.knativeAvailable=true']);
  assert.deepEqual(consumers(enabled.objects), expected('true'));
  const withoutStatement = resources => resources.map(object => {
    const copy = structuredClone(object);
    for (const {podSpec} of workloadPodSpecs([copy])) {
      for (const container of [...(podSpec.initContainers ?? []), ...(podSpec.containers ?? [])]) {
        if (container.env) container.env = container.env.filter(e => e.name !== 'FUNCTIONS_KNATIVE_AVAILABLE');
      }
    }
    return copy;
  });
  assert.deepEqual(withoutStatement(enabled.objects), withoutStatement(objects));
  assert.equal(objects.some(o => /knative\.dev/.test(o.apiVersion)), false);
});

test('Knative availability schema rejects strings and non-boolean values', () => {
  for (const value of ['false', 'true', 'unavailable', '0']) {
    const result = run('helm', ['template', 'falcone-bbx', umbrellaChart, ...args,
      '--set-string', `global.alphaProof.knativeAvailable=${value}`]);
    assertFailure(result, value);
    assert.match(combined(result), /knativeAvailable/);
    assert.match(combined(result), /boolean/);
  }
});

test('Knative availability has no effect without the alpha', () => {
  for (const base of [[], [...args, '--set', 'global.alphaProof.enabled=false'],
    [...args, '--set', 'global.alphaFunctions.enabled=false', '--set', 'global.functionBuilds.enabled=false', '--set-json', 'global.functionsPools=[]']]) {
    const absent = render(umbrellaChart, [...base, '--set', 'global.alphaProof.knativeAvailable=false']);
    const available = render(umbrellaChart, [...base, '--set', 'global.alphaProof.knativeAvailable=true']);
    assert.doesNotMatch(absent.text, /FUNCTIONS_KNATIVE_AVAILABLE/);
    assert.deepEqual(available.objects, absent.objects);
  }
});

test('mounted chart-owned inputs never come from a later wave or phase', () => {
  for (const {object, podSpec} of workloadPodSpecs(objects)) {
    for (const volume of podSpec.volumes ?? []) {
      const kind = volume.secret ? 'Secret' : volume.configMap ? 'ConfigMap' : null;
      if (!kind) continue;
      const name = volume.secret?.secretName ?? volume.configMap.name;
      const sources = objects.filter(o => (o.kind === kind && o.metadata.name === name)
        || (kind === 'Secret' && o.kind === 'ExternalSecret' && o.spec.target?.name === name)
        || (kind === 'Secret' && o.kind === 'Certificate' && o.spec.secretName === name));
      for (const source of sources) {
        assert.ok(phase(object) === 'PostSync' || phase(source) !== 'PostSync', `${object.metadata.name}: ${name} phase`);
        assert.ok(phase(object) === 'PostSync' || wave(source) <= wave(object), `${object.metadata.name}: ${name} wave`);
      }
    }
  }
});

test('production and disabled prerequisites omit proof Jobs', () => {
  for (const extra of [
    ['--set', 'global.alphaProof.enabled=false'],
    ['--set', 'global.alphaBootstrap.enabled=false', '--set', 'global.functionBuilds.enabled=false', '--set-json', 'global.functionsPools=[]'],
    ['--set', 'global.alphaFunctions.enabled=false', '--set', 'global.functionBuilds.enabled=false', '--set-json', 'global.functionsPools=[]'],
    ['--set', 'global.environment=prod', '--set', 'global.functionBuilds.enabled=false', '--set-json', 'global.functionsPools=[]'],
    ['--skip-schema-validation', '--set', 'global.environment=production', '--set', 'global.functionBuilds.enabled=false', '--set-json', 'global.functionsPools=[]'],
  ]) {
    const result = render(umbrellaChart, [...args, ...extra, '--set', 'global.nativeWorkflowWorker.enabled=false']);
    assert.equal(executorEnv(result.objects).some(e => ['FUNCTIONS_INSTALLATION_SCOPE', 'ALPHA_PROOF_SCOPE'].includes(e.name)), false);
    assert.equal(result.objects.some(o => o.kind === 'Job' && o.metadata.name.startsWith('in-falcone-alpha-proof-')), false);
    assert.equal(result.objects.some(o => o.kind === 'ExternalSecret' && o.metadata.name.startsWith('alpha-proof-')), false);
  }
  const prod = render(umbrellaChart, ['-f', resolve(umbrellaChart, 'values/prod.yaml')]);
  assert.equal(prod.objects.some(o => o.metadata.name.startsWith('in-falcone-alpha-proof-')), false);
});

test('commands use the managed falcone image, file credentials, HTTPS API and no GitHub access', () => {
  const image = objects.find(o => o.kind === 'Deployment' && o.spec.template.spec.containers.some(c => c.name === 'control-plane')).spec.template.spec.containers.find(c => c.name === 'control-plane').image;
  for (const journey of journeys) {
    const pod = job(journey).spec.template.spec;
    assert.equal(job(journey).spec.backoffLimit, 0);
    const c = pod.containers[0];
    assert.equal(c.image, image);
    assert.equal(c.workingDir, '/repo');
    assert.deepEqual(c.command, ['node']);
    assert.deepEqual(c.args, journey === 'seed' ? ['/settings/runner.mjs', 'seed'] : ['--import', '/settings/identity.mjs', '/settings/runner.mjs', 'run', journey]);
    assert.equal(env(journey).ALPHA_PROOF_IDS_CONFIGMAP, 'in-falcone-alpha-proof-ids');
    assert.equal(env(journey).ALPHA_PROOF_SCOPE, 'falcone-staging');
    assert.equal(env(journey).FUNCTIONS_MIGRATION_API_URL, 'https://baas.musematic.ai');
    assert.equal(c.securityContext.readOnlyRootFilesystem, true);
    assert.equal(pod.imagePullSecrets, undefined);
    assert.doesNotMatch(JSON.stringify(pod), /github|git clone|git push|git commit|set -x|clientSecret":/i);
    for (const volume of pod.volumes.filter(v => v.secret)) {
      const name = volume.secret.secretName;
      assert.ok(objects.some(o => o.kind === 'ExternalSecret' && o.spec.target?.name === name)
        || ['in-falcone-openbao-client-ca','in-falcone-alpha-workflow-engine-tls'].includes(name), name);
    }
  }
  assert.doesNotMatch(text, /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----\s*\n\s*[A-Za-z0-9+/=]+/);
  assert.equal(env('seed').ALPHA_PROOF_PLATFORM_CREDENTIAL_FILE, '/platform/credential.json');
  assert.equal(env('seed').ALPHA_PROOF_WORKFLOW_INVOKE_SECRET_FILE, '/invoke/value');
  assert.equal(env('seed').ALPHA_PROOF_FUNCTIONS_FETCH_SECRET_FILE, '/fetch/value');
  assert.equal(env('seed').ALPHA_PROOF_COMPONENT_OCI_DIGEST, named('ConfigMap','in-falcone-alpha-functions-settings').data.ALPHA_PROOF_COMPONENT_OCI_DIGEST);
  for (const journey of ['flows', 'python-functions']) {
    assert.equal(env(journey).ALPHA_PROOF_CREDENTIALS_FILE, '/credentials/credentials.json');
    assert.equal(env(journey).ALPHA_PROOF_DATABASE_URL_FILE, '/database/url');
    assert.deepEqual(env(journey).ALPHA_PROOF_RUN_ID, {fieldRef: {fieldPath: 'metadata.uid'}});
    assert.equal(env(journey).ALPHA_PROOF_EVIDENCE_CONFIGMAP, `alpha-proof-${journey}-$(ALPHA_PROOF_RUN_ID)`);
    assert.equal(env(journey).FALCONE_PROOF_IMAGE, image);
    assert.equal(Boolean(env(journey).STORAGE_S3_ACCESS_KEY), journey === 'python-functions');
    if (journey !== 'flows') continue;
    assert.equal(env(journey).FLOWS_NATIVE_PRIVATE_KEY_FILE, '/facade/private-key');
    const ca = job(journey).spec.template.spec.initContainers[0].args[0];
    const written = [];
    new Function('require', ca)(() => ({readFileSync: p => p, writeFileSync: (...x) => written.push(x)}));
    assert.equal(written[0][1], '/ca/ca.crt\n/workflow-tls/tls.crt');
  }
});

test('unset API URL keeps the public API hostname for all three Jobs', () => {
  // Retain enabled prerequisites from staging, removing only its API override.
  const defaults = render(umbrellaChart, [...args, '--set', 'global.alphaProof.apiUrl=null',
    '--set', 'publicSurface.hostnames.api=api.example.com']);
  for (const journey of journeys) {
    const proof = defaults.objects.find(o => o.kind === 'Job' && o.metadata.name === `in-falcone-alpha-proof-${journey}`);
    assert.ok(proof, journey);
    assert.equal(proof.spec.template.spec.containers[0].env.find(e => e.name === 'FUNCTIONS_MIGRATION_API_URL').value,
      'https://api.example.com');
  }
});

test('API URL rejects non-HTTPS origins and values containing more than an origin', () => {
  for (const apiUrl of ['http://baas.musematic.ai', 'https://baas.musematic.ai/v1',
    'https://baas.musematic.ai/', 'https://baas.musematic.ai?query=1',
    'https://baas.musematic.ai#fragment', 'https://user@baas.musematic.ai']) {
    const result = run('helm', ['template', 'falcone-bbx', umbrellaChart, ...args,
      '--set-string', `global.alphaProof.apiUrl=${apiUrl}`]);
    assertFailure(result, apiUrl);
    assert.match(combined(result), /alphaProof.apiUrl must be an https origin/);
  }
});

test('ESO database URL preserves percent-encoded spaces in the staging template', () => {
  const url = named('ExternalSecret', 'alpha-proof-database').spec.target.template.data.url;
  assert.doesNotMatch(url, /%!/);
  assert.equal(url, 'postgresql://{{ .username | urlquery | replace "+" "%20" }}:{{ .password | urlquery | replace "+" "%20" }}@falcone-bbx-postgresql:5432/in_falcone');
});

test('ESO renders one credentials JSON from exactly the seeded records, without values', () => {
  const es = named('ExternalSecret','alpha-proof-credentials');
  assert.equal(wave(es), 6);
  assert.equal(es.spec.target.template.engineVersion, 'v2');
  const paths = [...new Set(es.spec.data.map(d => d.remoteRef.key))].sort();
  assert.deepEqual(paths, ['dry-run/operator','functions/operator','functions/test'].map(p => `alpha/proofs/${p}`).sort());
  assert.equal(es.spec.data.length, 15);
  for (const prefix of ['functions', 'functionsTest', 'dryRun', 'flows', 'flowsTest']) {
    const entries = es.spec.data.filter(d => d.secretKey.startsWith(prefix) && (prefix !== 'functions' || !d.secretKey.startsWith('functionsTest')) && (prefix !== 'flows' || !d.secretKey.startsWith('flowsTest')));
    assert.deepEqual(entries.map(d => d.remoteRef.property), ['clientId','clientSecret','tokenEndpoint']);
    const record = prefix === 'dryRun' ? 'dry-run/operator' : prefix.endsWith('Test') ? 'functions/test' : 'functions/operator';
    assert.ok(entries.every(d => d.remoteRef.key === `alpha/proofs/${record}`));
  }
  const template = es.spec.target.template.data['credentials.json'];
  for (const key of ['functions','functions-test','dry-run','flows','flows-test']) assert.ok(template.includes(`"${key}"`));
  assert.deepEqual(JSON.parse(named('ConfigMap','in-falcone-alpha-proof-settings').data['settings.json']), {});
  const custom = render(umbrellaChart, [...args, '--set', 'global.alphaProof.baoPath=custom/proofs', '--set', 'global.alphaWorkflow.idsConfigMap=custom-ids']);
  const seed = custom.objects.find(o => o.kind === 'Job' && o.metadata.name.endsWith('proof-seed'));
  assert.equal(seed.spec.template.spec.containers[0].env.find(e => e.name === 'ALPHA_PROOF_IDS_CONFIGMAP').value, 'custom-ids');
  const credentials = custom.objects.find(o => o.kind === 'ExternalSecret' && o.metadata.name === 'alpha-proof-credentials');
  assert.ok(credentials.spec.data.every(d => d.remoteRef.key.startsWith('custom/proofs/')));
});

test('native alpha disabled preserves the absence of alpha-proof credentials', () => {
  // alphaProof.enabled also requires alphaFunctions.enabled.
  const disabled = render(umbrellaChart, [...args, '--set', 'global.alphaFunctions.enabled=false', '--set', 'global.functionBuilds.enabled=false', '--set-json', 'global.functionsPools=[]']);
  assert.equal(disabled.objects.some(o => o.kind === 'ExternalSecret'
    && o.metadata.name === 'alpha-proof-credentials'), false);
});

test('seed RBAC grants only get on its ids ConfigMap and namespaced create', () => {
  const role = named('Role','in-falcone-alpha-proof-seed');
  assert.deepEqual(role.rules, [
    {apiGroups:[''],resources:['configmaps'],resourceNames:['in-falcone-alpha-proof-ids'],verbs:['get']},
    {apiGroups:[''],resources:['configmaps'],verbs:['create']},
  ]);
  const bootstrap = named('Job','openbao-function-invocation-seed').spec.template.spec.containers.find(c => c.name === 'function-invocation-seed').args.join('\n');
  assert.match(bootstrap, /auth\/kubernetes\/role\/alpha-proof-seed/);
  assert.match(bootstrap, /bound_service_account_names=in-falcone-alpha-proof-seed/);
  assert.match(bootstrap, /token_policies=alpha-proof-seed token_ttl=20m/);
  for (const workspace of ['functions','flows','dry-run']) for (const kind of ['operator','test']) assert.ok(bootstrap.includes(`secret/data/alpha/proofs/${workspace}/${kind}`));
  assert.doesNotMatch(bootstrap.match(/FALCONE_PROOF_POLICY'([\s\S]*?)FALCONE_PROOF_POLICY/)[1], /delete|list|\*/);
});

test('OpenBao auth uses its restricted identity, memory token and a sanitized failure', async () => {
  let written;
  const dependencies = {
    env: {ALPHA_PROOF_BAO_URL:'https://bao'}, read: async () => 'synthetic-jwt',
    request: async (url, options) => {
      assert.equal(url,'https://bao/v1/auth/kubernetes/login');
      assert.equal(options.redirect,'error');
      assert.deepEqual(JSON.parse(options.body),{role:'alpha-proof-seed',jwt:'synthetic-jwt'});
      return {ok:true,json:async () => ({auth:{client_token:'synthetic-token'}})};
    },
    write: async (...args) => {written = args;},
  };
  await authenticate(dependencies);
  assert.deepEqual(written,['/auth/token','synthetic-token',{mode:0o400,flag:'wx'}]);
  await assert.rejects(authenticate({...dependencies,request:async () => ({ok:false,status:403})}),{message:'ALPHA_PROOF_BAO_AUTH_FAILED'});
  assert.equal(job('seed').spec.template.spec.volumes.find(v => v.name === 'auth').emptyDir.medium,'Memory');
});

test('evidence identity follows the managed image and every attempt gets its own name', async () => {
  const commit = '465a965' + 'a'.repeat(33);
  const config = Buffer.from(JSON.stringify({config:{Labels:{'org.opencontainers.image.revision':commit}}}));
  const hash = data => `sha256:${createHash('sha256').update(data).digest('hex')}`;
  const manifest = Buffer.from(JSON.stringify({config:{digest:hash(config)}}));
  const request = async (url, options) => {
    assert.ok(url.startsWith('https://ghcr.io/'));
    if (url.includes('/token?')) return {ok:true,json:async () => ({token:'anonymous-pull-token'})};
    assert.equal(options.headers.authorization,'Bearer anonymous-pull-token');
    return {ok:true,arrayBuffer:async () => url.includes('/blobs/') ? config : manifest};
  };
  const image = 'ghcr.io/gntik-ai/in-falcone-control-plane:git-465a965';
  assert.deepEqual(await identity(image,request),{commit,imageDigest:hash(manifest)});
  await assert.rejects(identity(image.replace('465a965','aaaaaaa'),request),/PROOF_IMAGE_COMMIT/);
  await assert.rejects(identity(`ghcr.io/gntik-ai/in-falcone-control-plane@sha256:${'0'.repeat(64)}`,request),/PROOF_IMAGE_MISMATCH/);
  await assert.rejects(identity('https://untrusted/image',request),/PROOF_IMAGE_REFUSED/);
  for (const journey of ['flows','flows-native','flows-rehearsal','python-functions']) for (const uid of ['a','b']) {
    const e = {FALCONE_PROOF_IMAGE:image,FALCONE_PROOF_JOURNEY:journey,ALPHA_PROOF_RUN_ID:`${uid.repeat(8)}-aaaa-aaaa-aaaa-aaaaaaaaaaaa`};
    await prepare(e,ref => identity(ref,request));
    assert.equal(e.ALPHA_PROOF_COMMIT,commit);
    assert.equal(e.ALPHA_PROOF_IMAGE_DIGEST,hash(manifest));
    assert.equal(e.ALPHA_PROOF_EVIDENCE_CONFIGMAP,`alpha-proof-${journey}-${e.ALPHA_PROOF_RUN_ID}`);
  }
  const script = readFileSync(resolve(umbrellaChart,'files/alpha-proof/identity.mjs'),'utf8');
  assert.doesNotMatch(script,/console\.|git push|github\.com|writeFile/);
});

test('seed CLI preserves upstream public errors and hides adapter setup errors', async () => {
  let stderr = '';
  const output = {write: line => {stderr += line;}};
  const runner = async () => {throw new Error('ALPHA_PROOF_ALLOWLIST_PROPAGATION_TIMEOUT');};
  assert.equal(await cli(['seed'], {}, {runner, api:{}, send:async () => {}}, output), 1);
  assert.equal(stderr, 'ALPHA_PROOF_ALLOWLIST_PROPAGATION_TIMEOUT\n');
  stderr = '';
  assert.equal(await cli(['seed'], {}, {runner, api:{get namespace() {throw new Error('private adapter detail');}}, send:async () => {}}, output), 1);
  assert.equal(stderr, 'ALPHA_PROOF_COMMAND_FAILED\n');
});

test('Argo tracking is attached at creation without changing runner data, stdout or RBAC', async () => {
  const data = {'evidence.json':'runner evidence bytes\n'};
  let created, logged, sends = 0;
  const api = {namespace:'in-falcone-staging', getConfigMap:async () => null};
  const send = async (method, path, body) => {
    sends++;
    assert.equal(method,'POST');
    assert.equal(path,'/api/v1/namespaces/in-falcone-staging/configmaps');
    created = body; return body;
  };
  const kube = managedApi(api,'falcone-staging',send);
  assert.equal(kube.getConfigMap,api.getConfigMap);
  const stored = await kube.createConfigMap('proof-run',data,true);
  assert.equal(stored.data,data);
  assert.equal(stored.immutable,true);
  assert.equal(stored.metadata.annotations['argocd.argoproj.io/tracking-id'],'falcone-staging:/ConfigMap:in-falcone-staging/proof-run');
  assert.equal(stored.metadata.annotations['argocd.argoproj.io/sync-options'],'Prune=false,Delete=false');
  assert.equal(stored.metadata.annotations['argocd.argoproj.io/compare-options'],'IgnoreExtraneous');
  for (const argv of [['seed'],['run','flows-native'],['run','flows'],['run','flows-rehearsal'],['run','python-functions']]) {
    const e = {FALCONE_PROOF_ARGO_APPLICATION:'falcone-staging'};
    await launch(argv,e,{api,send,runner:async (args,env,services) => {
      assert.equal(args,argv); assert.equal(env,e);
      const managed = await services.createKubernetesApi();
      await managed.createConfigMap('proof-run',data,true);
      logged = data['evidence.json'];
    }});
    assert.equal(created.data['evidence.json'],logged);
  }
  const completedSends = sends;
  await assert.rejects(launch(['run','flows'],{}, {api,send,runner:async () => {throw new Error('ALPHA_PROOF_FAILED');}}),{message:'ALPHA_PROOF_FAILED'});
  assert.equal(sends, completedSends, 'the adapter creates no evidence after a runner failure');
});
