import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import test from 'node:test';
import {runInNewContext} from 'node:vm';
import {createServer, request} from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {render, run, umbrellaChart} from './blackbox/fixtures/blackbox.mjs';

const args = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(n => ['-f', resolve(umbrellaChart, `values/${n}.yaml`)]);
const image = 'ghcr.io/gntik-ai/falcone-function-builder@sha256:63c2ef2f9ee4f6efe2f3da5885b53372a513ab02c5aa5ee725b3230a8948cffa';
const enabled = ['--set', 'global.functionBuilds.enabled=true', '--set', `global.functionBuilds.builderImage=${image}`, '--set', 'global.functionBuilds.testers[0]=named-tester'];
const off = render(umbrellaChart, [...args, '--set', 'global.functionBuilds.enabled=false']);
const on = render(umbrellaChart, args);
const namespace = 'falcone-bbx-function-builds';
const scoped = on.objects.filter(o => o.metadata.namespace === namespace);
const cp = on.objects.find(o => o.kind === 'Deployment' && o.spec.template.spec.containers.some(c => c.name === 'control-plane'));

test('staging pins the builder by digest, with no tag', () => {
  const container = cp.spec.template.spec.containers.find(c => c.name === 'control-plane');
  assert.equal(container.env.find(e => e.name === 'FUNCTIONS_BUILDER_IMAGE').value, image);
});
test('disabled builds remove build resources and settings', () => {
  assert.equal(render(umbrellaChart, [...args, '--set', 'global.functionBuilds.enabled=false']).text, off.text);
  assert.equal(off.objects.some(o => o.metadata.name.includes('function-build')), false);
  assert.equal(off.text.includes('FUNCTIONS_SOURCE_BUILD'), false);
});
test('build namespace restricts all pods to control plane TLS upload only, without DNS', () => {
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
  assert.equal(env.FUNCTIONS_SOURCE_BUILD_TESTERS, '*');
  assert.equal(env.FUNCTIONS_BUILD_NAMESPACE, namespace);
  assert.equal(env.FUNCTIONS_BUILDER_IMAGE, image);
  assert.equal(env.FUNCTIONS_BUILD_MAX_CONCURRENT, '2');
  const host = 'falcone-function-build-upload.internal';
  assert.equal(env.FUNCTIONS_BUILD_UPLOAD_URL_BASE, `https://${host}:8444`);
  for (const name of ['FUNCTIONS_BUILD_UPLOAD_URL', 'FUNCTIONS_BUILD_UPLOAD_CA']) assert.equal(env[name], undefined);
  const service = on.objects.find(o => o.kind === 'Service' && o.metadata.name === 'falcone-bbx-function-build-upload');
  assert.equal(service, undefined);
  assert.deepEqual(env.FUNCTIONS_BUILD_UPLOAD_HOST_IP, {fieldRef: {fieldPath: 'status.podIP'}});
  const cert = on.objects.find(o => o.kind === 'Certificate' && o.spec.dnsNames.includes(host));
  const tlsVolume = pod.volumes.find(v => v.name === 'build-upload-tls');
  assert.equal(tlsVolume.secret.secretName, cert.spec.secretName);
  const caVolume = pod.volumes.find(v => v.name === 'build-upload-ca');
  assert.equal(caVolume.configMap.name, 'in-falcone-alpha-functions-identity-ca');
  const main = pod.containers.find(c => c.name === 'control-plane');
  assert.ok(main.volumeMounts.some(m => env.FUNCTIONS_BUILD_UPLOAD_CA_FILE.startsWith(m.mountPath)));
  assert.ok(pod.containers.some(c => c.name === 'function-build-upload-tls'));
  const script = on.objects.find(o => o.kind === 'ConfigMap' && o.metadata.name.endsWith('-function-build-upload')).data['relay.mjs'];
  assert.equal(cp.spec.template.metadata.annotations['in-falcone.io/function-build-upload-checksum'],
    createHash('sha256').update(script.trimEnd()).digest('hex'));
});
test('tag images, production, non-staging, missing alpha and excessive concurrency are refused', () => {
  const taggedImage = run('helm', ['template', 'falcone-bbx', umbrellaChart, ...args, ...enabled,
    '--set', 'global.functionBuilds.builderImage=ghcr.io/gntik-ai/falcone-function-builder:latest']);
  assert.notEqual(taggedImage.status, 0);
  assert.match(taggedImage.stderr, /\/global\/functionBuilds\/builderImage/);
  for (const extra of [
    ['--set', 'global.environment=prod'], ['--set', 'global.environment=dev'],
    ['--set', 'global.alphaFunctions.enabled=false'], ['--set', 'global.alphaBootstrap.enabled=false'],
    ['--set', 'global.functionBuilds.maxConcurrent=3'],
  ]) assert.notEqual(run('helm', ['template', 'falcone-bbx', umbrellaChart, ...args, ...enabled, ...extra]).status, 0);
});
test('the previous builder digest remains only as the documented way back', () => {
  const previous = 'sha256:69f58d3ac668f552f3ca511f24005bacc29448cd668de81bd68b25e3d3f93fe4';
  assert.equal(on.text.includes(previous), false);
  const docs = readFileSync(resolve(umbrellaChart, 'docs/alpha-functions.md'), 'utf8');
  assert.equal(docs.split(previous).length, 2);
  assert.ok(docs.indexOf(previous) > docs.indexOf('| Image | New | Way back |'));
});
test('documentation explicitly limits the beta', () => {
  const docs = readFileSync(resolve(umbrellaChart, 'docs/alpha-functions.md'), 'utf8');
  assert.match(docs, /not security-qualified/);
  assert.match(docs, /workspace_owner.*workspace_admin.*workspace_developer/s);
  assert.match(docs, /verified binding/);
  assert.match(docs, /older Falcone reads `"\*"` as a user name/);
  assert.match(docs, /testers: \["superadmin", "falcone-tester", "falcone-developer"\]/);
});

test('TLS relay refuses unrelated routes and forwards uploads only to loopback', () => {
  const source = on.objects.find(o => o.kind === 'ConfigMap' && o.metadata.name.endsWith('-function-build-upload')).data['relay.mjs'];
  let handler;
  let forwarded;
  runInNewContext(source.replace(/^import .*;$/gm, ''), {
    setInterval: () => ({unref() {}}), clearInterval() {},
    readFileSync: () => 'in-memory-test-placeholder',
    createServer: (_tls, callback) => { handler = callback; return {on() {}, listen: (port, host) => {
      assert.equal(port, 8444); assert.equal(host, '0.0.0.0');
    }}; },
    request: options => { forwarded = options; return {on() {}, destroy() {}}; },
  });
  for (const [method, url] of [['GET', '/v1/internal/function-builds/id/result'],
    ['POST', '/admin'], ['POST', '/v1/platform/functions/builds/id/upload'], ['POST', '/v1/internal/function-builds/../result'],
    ['POST', '/v1/internal/function-builds/id/result?redirect=elsewhere']]) {
    let status;
    handler({method, url}, {writeHead: value => {status = value;}, end() {}});
    assert.equal(status, 404); assert.equal(forwarded, undefined);
  }
  handler({method: 'POST', url: '/v1/internal/function-builds/build-id/result',
    headers: {}, on() {}, pipe() {}}, {});
  assert.equal(forwarded.hostname, '127.0.0.1');
  assert.equal(forwarded.port, 8080);
  assert.equal(forwarded.method, 'POST');
  assert.equal(forwarded.path, '/v1/internal/function-builds/build-id/result');
});

// Helm reuse-values may omit defaults introduced since the original install.
test('historical values without functionBuilds still render with builds disabled', () => {
  const historical = render(umbrellaChart, [...args, '--set', 'global.functionBuilds=null']);
  assert.equal(historical.text, off.text);
});

test('limits and quota admit three two-container builds with bounded scratch storage', () => {
  const limits = scoped.find(o => o.kind === 'LimitRange').spec.limits[0];
  const quota = scoped.find(o => o.kind === 'ResourceQuota').spec.hard;
  const quantity = value => {
    const [, n, unit = ''] = String(value).match(/^(\d+)(m|Mi|Gi)?$/);
    return Number(n) * ({m: 0.001, Mi: 2 ** 20, Gi: 2 ** 30, '': 1}[unit]);
  };
  const containers = [
    {requests: {cpu: '500m', memory: '1Gi', 'ephemeral-storage': '1Gi'}, limits: {cpu: '2', memory: '4Gi', 'ephemeral-storage': '3Gi'}},
    {limits: {cpu: '200m', memory: '128Mi', 'ephemeral-storage': '64Mi'}},
  ];
  for (const resource of ['cpu', 'memory', 'ephemeral-storage']) {
    for (const container of containers) {
      assert.ok(quantity(container.limits[resource]) <= quantity(limits.max[resource]));
      assert.ok(quantity(container.requests?.[resource] ?? limits.defaultRequest[resource]) <= quantity(container.limits[resource]));
    }
    for (const type of ['requests', 'limits']) {
      const total = containers.reduce((sum, c) => sum + quantity(c[type]?.[resource] ?? limits.defaultRequest[resource]), 0);
      assert.ok(3 * total <= quantity(quota[`${type}.${resource}`]));
    }
  }
  // work, build tmp, output and upload tmp emptyDirs fit the pod storage limit.
  assert.ok(quantity('2Gi') + quantity('768Mi') + 2 * quantity('64Mi') <= quantity('3Gi') + quantity('64Mi'));
});

test('rendered relay forwards a POST to the real Falcone result route', async t => {
  const upstream = createServer(async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/internal/function-builds/build-id/result');
    assert.equal(req.headers.authorization, 'Bearer test-placeholder');
    let body = '';
    for await (const chunk of req) body += chunk;
    assert.equal(body, 'build-result');
    res.writeHead(202);
    res.end('accepted');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  let relay;
  const source = on.objects.find(o => o.kind === 'ConfigMap' && o.metadata.name.endsWith('-function-build-upload')).data['relay.mjs'];
  // Exercise the rendered HTTP handler over sockets; cert-manager owns TLS material.
  runInNewContext(source.replace(/^import .*;$/gm, ''), {
    setInterval: () => ({unref() {}}), clearInterval() {},
    readFileSync: () => 'in-memory-test-placeholder',
    createServer: (_tls, handler) => {
      relay = createServer(handler);
      return {on() {}, listen: () => relay.listen(0, '127.0.0.1')};
    },
    request: (options, callback) => {
      assert.equal(options.hostname, '127.0.0.1');
      assert.equal(options.port, 8080);
      return request({...options, port: upstream.address().port}, callback);
    },
  });
  await once(relay, 'listening');
  t.after(() => relay.close());
  const response = await fetch(`http://127.0.0.1:${relay.address().port}/v1/internal/function-builds/build-id/result`, {
    method: 'POST', headers: {authorization: 'Bearer test-placeholder'}, body: 'build-result',
  });
  assert.equal(response.status, 202);
  assert.equal(await response.text(), 'accepted');
});


// This compares current values with an explicit builds-off override, not with the base
// commit; it checks build opt-in isolation but cannot detect unrelated drift from base.
test('defaults remain off and other current values renders match an explicit builds-off override', () => {
  const defaults = render(umbrellaChart);
  assert.equal(defaults.text.includes('FUNCTIONS_SOURCE_BUILD'), false);
  assert.equal(defaults.objects.some(o => o.metadata.name.includes('function-build')), false);
  const files = readdirSync(resolve(umbrellaChart, 'values'), {recursive: true})
    .filter(name => name.endsWith('.yaml') && !['staging.yaml', 'staging-argocd.yaml'].includes(name));
  for (const file of files) {
    const values = ['-f', resolve(umbrellaChart, 'values', file)];
    assert.equal(render(umbrellaChart, values).text,
      render(umbrellaChart, [...values, '--set', 'global.functionBuilds.enabled=false']).text, file);
  }
});


test('tester lists accept names, nobody, or the single wildcard without other render changes', () => {
  const names = ['superadmin', 'falcone-tester', 'falcone-developer'];
  for (const testers of [names, [], ['*']]) {
    const rendered = render(umbrellaChart, [...args, '--set-json',
      `global.functionBuilds.testers=${JSON.stringify(testers)}`]);
    const objects = structuredClone(rendered.objects);
    const deployment = objects.find(o => o.kind === 'Deployment' &&
      o.spec.template.spec.containers.some(c => c.name === 'control-plane'));
    const env = deployment.spec.template.spec.containers.find(c => c.name === 'control-plane')
      .env.find(e => e.name === 'FUNCTIONS_SOURCE_BUILD_TESTERS');
    assert.equal(env.value, testers.join(','));
    env.value = '*';
    assert.deepEqual(objects, on.objects, 'only FUNCTIONS_SOURCE_BUILD_TESTERS may differ');
  }
});

test('schema refuses mixed, duplicate and embedded tester wildcards', () => {
  for (const testers of [['*', 'name'], ['name', '*'], ['*', '*'], ['name*']]) {
    const result = run('helm', ['template', 'falcone-bbx', umbrellaChart, ...args,
      '--set-json', `global.functionBuilds.testers=${JSON.stringify(testers)}`]);
    assert.notEqual(result.status, 0, JSON.stringify(testers));
    assert.match(result.stderr, /schema/i);
    assert.match(result.stderr, /testers/);
  }
});
