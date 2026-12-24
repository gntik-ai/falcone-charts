import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {render, run, umbrellaChart} from './blackbox/fixtures/blackbox.mjs';

const args = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(n => ['-f', resolve(umbrellaChart, `values/${n}.yaml`)]);
const image = `example/builder@sha256:${'a'.repeat(64)}`;
const enabled = ['--set', 'global.functionBuilds.enabled=true', '--set', `global.functionBuilds.builderImage=${image}`, '--set', 'global.functionBuilds.testers[0]=named-tester'];
const off = render(umbrellaChart, args);
const on = render(umbrellaChart, [...args, ...enabled]);
const namespace = 'falcone-bbx-function-builds';
const scoped = on.objects.filter(o => o.metadata.namespace === namespace);
const cp = on.objects.find(o => o.kind === 'Deployment' && o.spec.template.spec.containers.some(c => c.name === 'control-plane'));

test('disabled builds leave staging manifests unchanged', () => {
  assert.equal(render(umbrellaChart, [...args, '--set', 'global.functionBuilds.enabled=false']).text, off.text);
  assert.equal(off.objects.some(o => o.metadata.name.includes('function-build')), false);
  assert.equal(off.text.includes('FUNCTIONS_SOURCE_BUILD'), false);
});
test('build namespace restricts all pods to control plane TLS upload only', () => {
  assert.equal(on.objects.find(o => o.kind === 'Namespace' && o.metadata.name === namespace).metadata.labels['pod-security.kubernetes.io/enforce'], 'restricted');
  const policies = scoped.filter(o => o.kind === 'NetworkPolicy');
  assert.equal(policies.length, 2);
  for (const policy of policies) assert.deepEqual(policy.spec.podSelector, {});
  assert.deepEqual(policies.find(o => o.metadata.name === 'deny-all').spec, {podSelector: {}, policyTypes: ['Ingress', 'Egress'], ingress: [], egress: []});
  const egress = policies.find(o => o.metadata.name === 'upload-only').spec.egress;
  assert.deepEqual(egress, [{to: [{namespaceSelector: {matchLabels: {'kubernetes.io/metadata.name': 'falcone-bbx'}}, podSelector: {matchLabels: cp.spec.selector.matchLabels}}], ports: [{protocol: 'TCP', port: 8444}]}]);
  assert.equal(scoped.find(o => o.kind === 'ResourceQuota').spec.hard['count/jobs.batch'], '3');
  assert.equal(scoped.find(o => o.kind === 'LimitRange').spec.limits[0].default.memory, '2Gi');
});
test('build RBAC is confined and binds the actual control plane service account', () => {
  const roles = on.objects.filter(o => o.kind === 'Role' && o.metadata.name === 'function-builds');
  assert.equal(roles.length, 1);
  assert.equal(roles[0].metadata.namespace, namespace);
  assert.deepEqual(roles[0].rules, [
    {apiGroups: ['batch'], resources: ['jobs'], verbs: ['create', 'get', 'list', 'delete']},
    {apiGroups: [''], resources: ['configmaps', 'secrets'], verbs: ['create', 'get', 'list', 'delete']},
    {apiGroups: [''], resources: ['pods'], verbs: ['get', 'list']},
  ]);
  assert.deepEqual(scoped.find(o => o.kind === 'RoleBinding').subjects, [{kind: 'ServiceAccount', name: cp.spec.template.spec.serviceAccountName, namespace: 'falcone-bbx'}]);
  assert.equal(on.objects.some(o => o.kind === 'Secret'), false);
});
test('control plane receives build contract and TLS references only when enabled', () => {
  const pod = cp.spec.template.spec;
  const env = Object.fromEntries(pod.containers.find(c => c.name === 'control-plane').env.map(e => [e.name, e.value ?? e.valueFrom]));
  assert.equal(env.FUNCTIONS_SOURCE_BUILD, 'beta');
  assert.equal(env.FUNCTIONS_SOURCE_BUILD_TESTERS, 'named-tester');
  assert.equal(env.FUNCTIONS_BUILD_NAMESPACE, namespace);
  assert.equal(env.FUNCTIONS_BUILDER_IMAGE, image);
  assert.equal(env.FUNCTIONS_BUILD_MAX_CONCURRENT, '2');
  assert.deepEqual(env.FUNCTIONS_BUILD_UPLOAD_HOST_IP, {fieldRef: {fieldPath: 'status.podIP'}});
  assert.ok(env.FUNCTIONS_BUILD_UPLOAD_URL.startsWith('https://'));
  const main = pod.containers.find(c => c.name === 'control-plane');
  assert.ok(main.volumeMounts.some(m => env.FUNCTIONS_BUILD_UPLOAD_CA.startsWith(m.mountPath)));
  assert.ok(pod.containers.some(c => c.name === 'function-build-upload-tls'));
});
test('tag images, production, non-staging, missing alpha and excessive concurrency are refused', () => {
  for (const extra of [
    ['--set', 'global.functionBuilds.builderImage=example/builder:latest'],
    ['--set', 'global.environment=prod'], ['--set', 'global.environment=dev'],
    ['--set', 'global.alphaFunctions.enabled=false'], ['--set', 'global.alphaBootstrap.enabled=false'],
    ['--set', 'global.functionBuilds.maxConcurrent=3'],
  ]) assert.notEqual(run('helm', ['template', 'falcone-bbx', umbrellaChart, ...args, ...enabled, ...extra]).status, 0);
});
test('documentation explicitly limits the beta', () => {
  const docs = readFileSync(resolve(umbrellaChart, 'docs/alpha-functions.md'), 'utf8');
  assert.match(docs, /not security-qualified/);
  assert.match(docs, /named testers only/);
});

test('TLS relay refuses unrelated routes and forwards uploads only to loopback', () => {
  const source = on.objects.find(o => o.kind === 'ConfigMap' && o.metadata.name.endsWith('-function-build-upload')).data['relay.mjs'];
  let handler;
  let forwarded;
  runInNewContext(source.replace(/^import .*;$/gm, ''), {
    readFileSync: () => 'in-memory-test-placeholder',
    createServer: (_tls, callback) => { handler = callback; return {listen: (port, host) => {
      assert.equal(port, 8444); assert.equal(host, '0.0.0.0');
    }}; },
    request: options => { forwarded = options; return {on() {}, destroy() {}}; },
  });
  for (const [method, url] of [['GET', '/v1/platform/functions/builds/id/upload'],
    ['POST', '/admin'], ['POST', '/v1/platform/functions/builds/../upload'],
    ['POST', '/v1/platform/functions/builds/id/upload?redirect=elsewhere']]) {
    let status;
    handler({method, url}, {writeHead: value => {status = value;}, end() {}});
    assert.equal(status, 404); assert.equal(forwarded, undefined);
  }
  handler({method: 'POST', url: '/v1/platform/functions/builds/build-id/upload',
    headers: {}, on() {}, pipe() {}}, {});
  assert.equal(forwarded.hostname, '127.0.0.1');
  assert.equal(forwarded.port, 8080);
  assert.equal(forwarded.method, 'POST');
});
