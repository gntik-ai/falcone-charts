import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { configuration } from '../../../charts/in-falcone/files/alpha-functions/configure.mjs';
import { keycloakCredentials, main, register, registerPool } from '../../../charts/in-falcone/files/alpha-functions-pools/register.mjs';
import { acquire } from '../../../charts/in-falcone/files/alpha-functions/token.mjs';
import { render, run, combined, assertFailure, umbrellaChart, workloadPodSpecs } from '../fixtures/blackbox.mjs';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { BlockList, isIPv6 } from 'node:net';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(n => ['-f', resolve(umbrellaChart, `values/${n}.yaml`)]);
const one = [{ name: 'alpha', tenantId: 'tenant-one', workspaceId: 'workspace-one' }];
const two = [...one, { name: 'beta', tenantId: 'tenant-two', workspaceId: 'workspace-two' }];
const pools = list => ['--set-json', `global.functionsPools=${JSON.stringify(list)}`];
// values/staging.yaml lists a pool itself, so the no-pool base sets the list empty.
const none = render(umbrellaChart, [...args, ...pools([])]);
const withOne = render(umbrellaChart, [...args, ...pools(one)]);
const withTwo = render(umbrellaChart, [...args, ...pools(two)]);
const find = (rendered, kind, name) => rendered.objects.find(o => o.kind === kind && o.metadata.name === name);
const base = name => `falcone-bbx-alpha-functions-pool-${name}`;
const refused = (extra, pattern) => {
  const result = run('helm', ['template', 'falcone-bbx', umbrellaChart, '--namespace', 'falcone-bbx', ...args, ...extra]);
  assertFailure(result, extra.join(' '));
  assert.match(combined(result), pattern);
};
const publicPem = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' });
const settings = JSON.parse(find(none, 'ConfigMap', 'in-falcone-alpha-functions-settings').data['settings.json']);
const scripts = find(withTwo, 'ConfigMap', 'in-falcone-alpha-functions-pools-scripts').data;
const mounted = mkdtempSync(join(tmpdir(), 'pool-scripts-'));
for (const { key, path } of find(withTwo, 'Deployment', base('alpha')).spec.template.spec.volumes.find(v => v.name === 'pool-scripts').configMap.items) {
  mkdirSync(dirname(join(mounted, path)), { recursive: true });
  writeFileSync(join(mounted, path), scripts[key]);
}
const { poolConfiguration } = await import(pathToFileURL(join(mounted, 'alpha-functions-pools/configure.mjs')));
test.after(() => rmSync(mounted, { recursive: true, force: true }));
const key = p => createHash('sha256').update(`${p.tenantId}/${p.workspaceId}`).digest('hex').slice(0, 20);
const poolObjects = rendered => rendered.objects.filter(o => (o.metadata?.name ?? '').includes('alpha-functions-pool-'));

test('falcone-staging lists exactly the Beta pool and renders it beside the unchanged alpha pool', () => {
  const beta = { name: 'beta', tenantId: '52fdaf26-dc50-4b63-9baa-caf3fe8bb91f', workspaceId: '8f3a58db-6891-408e-b93e-83040d03a888' };
  const staging = render(umbrellaChart, args);
  assert.equal(staging.text, render(umbrellaChart, [...args, ...pools([beta])]).text);
  for (const kind of ['Deployment', 'Service', 'ServiceAccount', 'NetworkPolicy']) assert.ok(find(staging, kind, base('beta')), kind);
  assert.deepEqual(poolObjects(staging).filter(o => o.kind === 'Deployment').map(o => o.metadata.name), [base('beta')]);
  assert.deepEqual(JSON.parse(find(staging, 'ConfigMap', 'in-falcone-alpha-functions-pool-beta-ids').data['ids.json']),
    { tenantId: beta.tenantId, workspaceId: beta.workspaceId, functions: [], pool: { name: 'beta', profile: 'falcone-staging-python-pool-beta' } });
  const fetchSecret = `in-falcone-alpha-functions-pool-${key(beta)}-fetch`;
  assert.equal(find(staging, 'ExternalSecret', `alpha-functions-pool-${key(beta)}-fetch`).spec.target.name, fetchSecret);
  assert.equal(find(staging, 'Deployment', base('beta')).spec.template.spec.volumes.find(v => v.name === 'fetch-secret').secret.secretName, fetchSecret);
  const job = find(staging, 'Job', 'in-falcone-alpha-functions-pools-registration').spec.template.spec;
  assert.deepEqual(JSON.parse(job.containers[0].env.find(e => e.name === 'FUNCTIONS_POOLS').value), [beta]);
  assert.deepEqual(JSON.parse(find(staging, 'ConfigMap', 'in-falcone-alpha-functions-pools').data['pools.json']), [{
    tenantId: beta.tenantId, workspaceId: beta.workspaceId, workerUrl: `http://${base('beta')}.falcone-bbx.svc:8080/v1/execute`,
    audience: 'urn:falcone-staging:native:worker', poolProfile: 'falcone-staging-python-pool-beta',
  }]);
  // No secret value: the same Secret objects as without the pool, and the credential is only ever referenced.
  const secretObjects = rendered => rendered.objects.filter(o => o.kind === 'Secret');
  assert.deepEqual(secretObjects(staging), secretObjects(none));
  for (const name of ['PGPASSWORD', 'KEYCLOAK_ADMIN_PASSWORD']) {
    const entry = job.containers[0].env.find(e => e.name === name);
    assert.ok(entry.valueFrom?.secretKeyRef && entry.value === undefined, name);
  }
  // Against the base: every alpha pool object is identical, and the control plane gains only the mount and variable.
  for (const object of none.objects.filter(o => /alpha-functions(?!-pool)/.test(o.metadata.name)))
    assert.deepEqual(find(staging, object.kind, object.metadata.name), object, `${object.kind}/${object.metadata.name}`);
  const stripped = structuredClone(staging.objects.find(o => o.kind === 'Deployment' && o.metadata.name === 'falcone-bbx-control-plane'));
  const { template } = stripped.spec;
  delete template.metadata.annotations['in-falcone.io/functions-pools-checksum'];
  template.spec.volumes = template.spec.volumes.filter(v => v.name !== 'functions-pools');
  const container = template.spec.containers.find(c => c.name === 'control-plane');
  container.env = container.env.filter(e => !['NATIVE_WORKER_POOLS_FILE', 'FUNCTIONS_SECRET_GRANT_PORT', 'FUNCTION_EGRESS_ENABLED', 'PUBLIC_DOMAIN_ROOT'].includes(e.name));
  container.ports = container.ports.filter(p => p.name !== 'secret-grant');
  container.volumeMounts = container.volumeMounts.filter(m => m.name !== 'functions-pools');
  assert.deepEqual(stripped, find(none, 'Deployment', 'falcone-bbx-control-plane'));
});

test('every other values file renders byte-identical to an empty list, with no pool', () => {
  const directory = resolve(umbrellaChart, 'values');
  const files = readdirSync(directory, { recursive: true }).filter(name => name.endsWith('.yaml') && name !== 'staging.yaml');
  assert.ok(files.length > 0);
  for (const file of files) {
    const values = ['-f', resolve(directory, file)];
    // The Argo CD overlay enables the worker but gets its engine from staging.yaml.
    if (file === 'staging-argocd.yaml') values.push('--set', 'global.nativeWorkflowWorker.enabled=false');
    const plain = render(umbrellaChart, values);
    assert.equal(plain.text, render(umbrellaChart, [...values, ...pools([])]).text, file);
    assert.equal(poolObjects(plain).length, 0, file);
  }
});

test('no pool: an empty list renders no pool objects or pools file', () => {
  assert.equal(poolObjects(none).length, 0);
  assert.doesNotMatch(none.text, /NATIVE_WORKER_POOLS_FILE|functions-pools|alpha-functions-pool-/);
});

test('one pool and two pools render one full pool each; the existing pool is unchanged', () => {
  for (const [rendered, list] of [[withOne, one], [withTwo, two]]) {
    for (const { name } of list) {
      assert.deepEqual(['Deployment', 'Service', 'ServiceAccount', 'NetworkPolicy'].filter(k => !find(rendered, k, base(name))), []);
      assert.ok(find(rendered, 'ConfigMap', `in-falcone-alpha-functions-pool-${name}-ids`));
      assert.ok(find(rendered, 'ExternalSecret', `alpha-functions-pool-${key(list.find(p => p.name === name))}-fetch`));
      const pod = find(rendered, 'Deployment', base(name)).spec.template.spec;
      assert.deepEqual(pod.initContainers.map(c => c.name), ['tls-relay', 'configure', 'fetch-token', 'component-fetcher', 'component-sync']);
      assert.equal(pod.containers[0].name, 'worker');
      assert.ok(pod.volumes.some(v => v.name === 'artifacts' && v.emptyDir));
      assert.equal(pod.automountServiceAccountToken, false);
    }
    const names = poolObjects(rendered).filter(o => o.kind === 'Deployment').map(o => o.metadata.name);
    assert.deepEqual(names, list.map(p => base(p.name)));
    for (const [kind, name] of [['Deployment', 'falcone-bbx-alpha-functions'], ['Service', 'falcone-bbx-alpha-functions'],
      ['NetworkPolicy', 'falcone-bbx-alpha-functions'], ['ServiceAccount', 'falcone-bbx-alpha-functions'],
      ['ConfigMap', 'in-falcone-alpha-functions-settings'], ['ExternalSecret', 'alpha-functions-fetch']])
      assert.deepEqual(find(rendered, kind, name), find(none, kind, name), `${kind}/${name}`);
  }
  assert.equal(poolObjects(withOne).filter(o => o.kind === 'Deployment').length, 1);
});

test('pool requests: the total is small and stated per pool', () => {
  const cpu = v => String(v).endsWith('m') ? parseInt(v) : Number(v) * 1000;
  const memory = v => String(v).endsWith('Gi') ? parseInt(v) * 1024 : parseInt(v);
  const pod = find(withTwo, 'Deployment', base('alpha')).spec.template.spec;
  const resident = [...pod.initContainers.filter(c => c.restartPolicy === 'Always'), ...pod.containers];
  const total = key => resident.reduce((sum, c) => sum + (key === 'cpu' ? cpu : memory)(c.resources.requests[key]), 0);
  assert.equal(total('cpu'), 500);
  assert.equal(total('memory'), 1120);
  assert.equal(total('cpu') * 4, 2000);
});

test('refusals: same workspace twice, same name twice, more than four, bad ids, production scope, alphaFunctions off', () => {
  refused(pools([...one, { name: 'other', tenantId: 'tenant-one', workspaceId: 'workspace-one' }]), /one pool per workspace/);
  refused(pools([...one, { name: 'other', tenantId: 'tenant-other', workspaceId: 'workspace-one' }]), /one pool per workspace/);
  refused(pools([...one, { name: 'alpha', tenantId: 'tenant-two', workspaceId: 'workspace-two' }]), /listed twice/);
  refused(pools(Array.from({ length: 5 }, (_, i) => ({ name: `p${i}`, tenantId: `t${i}`, workspaceId: `w${i}` }))), /at most 4|maxItems|more than 4|Array must have at most/i);
  refused(pools([{ name: 'alpha', tenantId: 'tenant one', workspaceId: 'workspace-one' }]), /tenantId/);
  refused(pools([{ name: 'Alpha', tenantId: 'tenant-one', workspaceId: 'workspace-one' }]), /name/);
  for (const environment of ['production', 'prod'])
    refused(['--skip-schema-validation', '--set', 'global.functionBuilds.enabled=false', '--set', 'temporal.enabled=true', '--set', `global.environment=${environment}`, ...pools(one)], /production scope/);
  refused(['--set', 'global.functionBuilds.enabled=false', '--set', 'temporal.enabled=true', '--set', 'global.alphaFunctions.enabled=false', ...pools(one)], /requires alphaFunctions/);
  refused(['--set', 'global.functionBuilds.enabled=false', '--set', 'temporal.enabled=true', '--set', 'global.alphaBootstrap.enabled=false', '--set', 'global.nativeWorkflowWorker.enabled=false', ...pools(one)], /requires alphaFunctions/);
  // The empty list stays accepted in production scope, where it renders nothing of Functions.
  const prod = render(umbrellaChart, [...args, '--skip-schema-validation', '--set', 'global.functionBuilds.enabled=false', '--set', 'temporal.enabled=true', '--set', 'global.environment=production', '--set', 'global.nativeWorkflowWorker.enabled=false', ...pools([])]);
  assert.doesNotMatch(prod.text, /alpha-functions-pool-|NATIVE_WORKER_POOLS_FILE/);
});

test('the control plane gets exactly the entries in a mounted pools file', () => {
  for (const [rendered, list] of [[withOne, one], [withTwo, two]]) {
    const cp = rendered.objects.find(o => o.kind === 'Deployment' && o.spec.template.spec.containers.some(c => c.name === 'control-plane'));
    const container = cp.spec.template.spec.containers.find(c => c.name === 'control-plane');
    const file = container.env.find(e => e.name === 'NATIVE_WORKER_POOLS_FILE').value;
    const mount = container.volumeMounts.find(m => file.startsWith(m.mountPath + '/'));
    assert.equal(mount.readOnly, true);
    assert.equal(mount.subPath, undefined);
    const volume = cp.spec.template.spec.volumes.find(v => v.name === mount.name);
    assert.deepEqual(volume.configMap, { name: 'in-falcone-alpha-functions-pools' });
    const map = find(rendered, 'ConfigMap', volume.configMap.name);
    assert.equal(`${mount.mountPath}/pools.json`, file);
    assert.deepEqual(JSON.parse(map.data['pools.json']), list.map(p => ({
      tenantId: p.tenantId, workspaceId: p.workspaceId,
      workerUrl: `http://${base(p.name)}.falcone-bbx.svc:8080/v1/execute`,
      audience: 'urn:falcone-staging:native:worker', poolProfile: `falcone-staging-python-pool-${p.name}`,
    })));
    assert.ok(cp.spec.template.metadata.annotations['in-falcone.io/functions-pools-checksum']);
    // The old single pool is still configured as it was.
    assert.equal(container.env.find(e => e.name === 'NATIVE_WORKER_URL').value, 'http://falcone-bbx-alpha-functions.falcone-bbx.svc:8080/v1/execute');
  }
  assert.equal(find(withOne, 'ConfigMap', 'in-falcone-alpha-functions-pools') !== undefined, true);
});

test('a pool identity, key material and policies are scoped to its own tenant and workspace', async () => {
  for (const pool of two) {
    const other = two.find(p => p !== pool);
    const deployment = find(withTwo, 'Deployment', base(pool.name));
    const pod = deployment.spec.template.spec;
    // Configuration: the worker accepts only this tenant and workspace and starts with no component.
    const ids = JSON.parse(find(withTwo, 'ConfigMap', `in-falcone-alpha-functions-pool-${pool.name}-ids`).data['ids.json']);
    const config = poolConfiguration(ids, settings, publicPem);
    assert.equal(pod.initContainers.find(c => c.name === 'configure').command[1], '/pool-scripts/alpha-functions-pools/configure.mjs');
    assert.match(config.worker, new RegExp(`tenant = "${pool.tenantId}"`));
    assert.match(config.worker, new RegExp(`workspace = "${pool.workspaceId}"`));
    assert.match(config.worker, new RegExp(`pool_id = "falcone-staging-python-pool-${pool.name}"`));
    assert.ok(!config.worker.includes(other.tenantId) && !config.worker.includes(other.workspaceId));
    assert.deepEqual(config.components, []);
    assert.deepEqual(pod.volumes.find(v => v.name === 'ids').configMap, { name: `in-falcone-alpha-functions-pool-${pool.name}-ids` });
    // Credential: the fetch client is this workspace's, with this pool's own secret only.
    let client;
    await acquire({ read: async path => path === '/settings/settings.json' ? JSON.stringify(settings)
      : path === '/ids/ids.json' ? JSON.stringify(ids) : Buffer.from('a'.repeat(64)),
    request: async (url, options) => { client = options.body.get('client_id'); return { ok: true, json: async () => ({ token_type: 'Bearer', access_token: 'token' }) }; },
    write: async () => {} });
    assert.equal(client, `sa-alpha-proof-fetcher-${pool.workspaceId}`);
    const consumers = secret => workloadPodSpecs(withTwo.objects).flatMap(({ object, podSpec }) => {
      const volumes = (podSpec.volumes ?? []).filter(v => v.secret?.secretName === secret).map(v => v.name);
      return [...(podSpec.initContainers ?? []), ...podSpec.containers].filter(c => (c.volumeMounts ?? []).some(m => volumes.includes(m.name)))
        .map(c => `${object.metadata.name}/${c.name}`);
    });
    assert.deepEqual(consumers(`in-falcone-alpha-functions-pool-${key(pool)}-fetch`), [`${base(pool.name)}/fetch-token`, 'in-falcone-alpha-functions-pools-registration/register']);
    // Binding and configuration refusals of the pool script.
    for (const bad of [{ ...ids, workspaceId: 'bad workspace' }, { ...ids, functions: [{}] }, { ...ids, pool: {} }])
      assert.throws(() => poolConfiguration(bad, settings, publicPem), /pool binding refused/);
    assert.throws(() => configuration(ids, settings, publicPem), /proof component binding refused/);
    // No private signing or execution key and no other pool's secret reaches a pool pod.
    assert.doesNotMatch(JSON.stringify(pod.volumes), /component-signer"|execution-key|dispatcher|alpha-proof-ids/);
    assert.doesNotMatch(JSON.stringify(pod.volumes), new RegExp(`pool-(${other.name}|${key(other)})`));
    // Remote key and policy: one exact path per pool.
    const secret = find(withTwo, 'ExternalSecret', `alpha-functions-pool-${key(pool)}-fetch`);
    assert.deepEqual(secret.spec.data, [{ secretKey: 'value', remoteRef: { key: `alpha/functions/pool-${key(pool)}-fetch`, property: 'value' } }]);
    assert.equal(secret.spec.target.name, `in-falcone-alpha-functions-pool-${key(pool)}-fetch`);
    assert.match(withTwo.text, new RegExp(`path "secret/data/alpha/functions/pool-${key(pool)}-fetch"`));
    // Network: only this pool's pods, called only by the control plane; no way to reach another pool.
    const policy = find(withTwo, 'NetworkPolicy', base(pool.name)).spec;
    const own = deployment.spec.template.metadata.labels;
    const selects = (selector, labels) => Object.entries(selector.matchLabels).every(([k, v]) => labels[k] === v);
    assert.equal(selects(policy.podSelector, own), true);
    assert.equal(selects(policy.podSelector, find(withTwo, 'Deployment', base(other.name)).spec.template.metadata.labels), false);
    assert.equal(selects(policy.podSelector, find(withTwo, 'Deployment', 'falcone-bbx-alpha-functions').spec.template.metadata.labels), false);
    assert.equal(policy.ingress.length, 2);
    assert.deepEqual(policy.ingress[1].ports, [{ protocol: 'TCP', port: 9090 }]);
    const observability = withTwo.objects.find(o => o.kind === 'Deployment' && o.metadata.labels?.['app.kubernetes.io/name'] === 'observability');
    assert.deepEqual(policy.ingress[1].from, [{ podSelector: observability.spec.selector }]);
    assert.deepEqual(policy.ingress[0].ports, [{ protocol: 'TCP', port: 8080 }]);
    assert.equal(policy.ingress[0].from.length, 1);
    const cp = find(withTwo, 'Deployment', 'falcone-bbx-control-plane') ?? withTwo.objects.find(o => o.kind === 'Deployment' && o.spec.template.spec.containers.some(c => c.name === 'control-plane'));
    assert.deepEqual(policy.ingress[0].from[0].podSelector.matchLabels, cp.spec.selector.matchLabels);
    const everyPod = withTwo.objects.filter(o => o.kind === 'Deployment').map(o => o.spec.template.metadata.labels ?? {});
    for (const rule of [...policy.ingress, ...policy.egress]) for (const peer of rule.from ?? rule.to)
      if (peer.podSelector) for (const target of two) {
        const labels = find(withTwo, 'Deployment', base(target.name)).spec.template.metadata.labels;
        assert.equal(selects(peer.podSelector, labels), false, `${pool.name} policy reaches pool ${target.name}`);
      }
    assert.ok(everyPod.length > 0);
    // Service reaches only this pool's pods.
    assert.deepEqual(find(withTwo, 'Service', base(pool.name)).spec.selector, { 'falcone.dev/functions-pool': pool.name });
  }
  // The existing pool's policy and service never select a named pool's pods.
  const legacy = find(withTwo, 'NetworkPolicy', 'falcone-bbx-alpha-functions').spec.podSelector.matchLabels;
  for (const pool of two) assert.notEqual(find(withTwo, 'Deployment', base(pool.name)).spec.template.metadata.labels['falcone.dev/native-alpha'], legacy['falcone.dev/native-alpha']);
});

// Kubernetes egress semantics for a destination outside the cluster: policies selecting a pod add up,
// a rule without `to` or `ports` admits any, and pod or namespace peers never match such an address.
function inCidr(address, cidr) {
  const [network, prefix] = cidr.split('/');
  const family = isIPv6(network) ? 'ipv6' : 'ipv4';
  if (family !== (isIPv6(address) ? 'ipv6' : 'ipv4')) return false;
  const list = new BlockList();
  list.addSubnet(network, Number(prefix), family);
  return list.check(address, family);
}
function egressAdmits(rendered, labels, address, port, protocol = 'TCP') {
  const policies = rendered.objects.filter(o => o.kind === 'NetworkPolicy'
    && (o.metadata.namespace ?? 'falcone-bbx') === 'falcone-bbx' && o.spec.policyTypes.includes('Egress')
    && Object.entries(o.spec.podSelector.matchLabels ?? {}).every(([k, v]) => labels[k] === v)
    && !o.spec.podSelector.matchExpressions);
  assert.ok(policies.length > 0, 'an egress policy must isolate the pod');
  return policies.some(policy => (policy.spec.egress ?? []).some(rule =>
    (!rule.ports || rule.ports.some(p => (p.protocol ?? 'TCP') === protocol && (p.port === undefined || p.port === port)))
    && (!rule.to || rule.to.some(({ ipBlock }) => ipBlock && inCidr(address, ipBlock.cidr)
      && !(ipBlock.except ?? []).some(cidr => inCidr(address, cidr))))));
}

test('named pools, and only they, reach public addresses, on TCP 443 alone', () => {
  const staging = render(umbrellaChart, args);
  const publicAddresses = ['1.1.1.1', '93.184.216.34', '100.128.0.1', '172.32.0.1', '2606:4700:4700::1111'];
  const refusedAddresses = ['0.0.0.1', '10.0.0.1', '10.255.255.254', '172.16.0.1', '172.31.255.254', '192.168.1.1',
    '127.0.0.1', '169.254.169.254', '100.64.0.1', '100.127.255.254', '192.0.0.8', '192.0.2.1', '192.88.99.1',
    '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1', '255.255.255.255',
    '::1', 'fd00::1', 'fe80::1', 'ff02::1', '64:ff9b::a9fe:a9fe'];
  for (const [rendered, names] of [[staging, ['beta']], [withTwo, ['alpha', 'beta']]]) {
    const labels = name => find(rendered, 'Deployment', name).spec.template.metadata.labels;
    for (const name of names) {
      for (const address of publicAddresses) {
        assert.equal(egressAdmits(rendered, labels(base(name)), address, 443), true, `${name} ${address}:443`);
        for (const [port, protocol] of [[80, 'TCP'], [8443, 'TCP'], [443, 'UDP']])
          assert.equal(egressAdmits(rendered, labels(base(name)), address, port, protocol), false, `${name} ${address}:${port}/${protocol}`);
      }
      for (const address of refusedAddresses)
        assert.equal(egressAdmits(rendered, labels(base(name)), address, 443), false, `${name} ${address}:443`);
      // DNS, Keycloak and the control plane keep their rules.
      const [dns, internal, external, secrets, ...rest] = find(rendered, 'NetworkPolicy', base(name)).spec.egress;
      const alphaRules = find(rendered, 'NetworkPolicy', 'falcone-bbx-alpha-functions').spec.egress;
      assert.deepEqual([dns, internal], alphaRules);
      assert.deepEqual(external.ports, [{ protocol: 'TCP', port: 443 }]);
      assert.deepEqual(secrets, { to: [internal.to[1]], ports: [{ protocol: 'TCP', port: 8096 }] });
      assert.deepEqual(rest, []);
    }
    for (const address of [...publicAddresses, ...refusedAddresses])
      for (const port of [80, 443])
        assert.equal(egressAdmits(rendered, labels('falcone-bbx-alpha-functions'), address, port), false, `alpha ${address}:${port}`);
  }
});

test('the empty list leaves the alpha pool\'s scripts and settings without any pool handling', () => {
  const data = find(none, 'ConfigMap', 'in-falcone-alpha-functions-settings').data;
  assert.doesNotMatch(data['configure.mjs'] + data['fetch.py'] + data['token.mjs'], /ids\.pool|pool binding/);
  assert.equal(find(none, 'ConfigMap', 'in-falcone-alpha-functions-pools-scripts'), undefined);
  assert.equal(find(none, 'Job', 'in-falcone-alpha-functions-pools-registration'), undefined);
});

test('the registration Job is rendered without the alpha proof, before the pools, with the control plane connection', () => {
  const withoutProof = render(umbrellaChart, [...args, ...pools(two), '--set', 'global.alphaProof.enabled=false']);
  assert.equal(find(withoutProof, 'Job', 'in-falcone-alpha-proof-seed'), undefined);
  for (const rendered of [withTwo, withoutProof]) {
    const job = find(rendered, 'Job', 'in-falcone-alpha-functions-pools-registration');
    assert.equal(job.metadata.annotations['argocd.argoproj.io/hook'], 'Sync');
    const wave = o => Number(o.metadata.annotations['argocd.argoproj.io/sync-wave']);
    for (const p of two) assert.ok(wave(job) < wave(find(rendered, 'Deployment', base(p.name))));
    const container = job.spec.template.spec.containers[0];
    const env = Object.fromEntries(container.env.map(e => [e.name, e]));
    const cp = rendered.objects.find(o => o.kind === 'Deployment' && o.spec.template.spec.containers.some(c => c.name === 'control-plane'))
      .spec.template.spec.containers.find(c => c.name === 'control-plane');
    assert.equal(container.image, cp.image);
    for (const name of ['PGHOST', 'PGPORT', 'PGUSER', 'PGDATABASE', 'PGPASSWORD', 'KEYCLOAK_BASE_URL', 'KEYCLOAK_ADMIN_USERNAME',
      'KEYCLOAK_ADMIN_PASSWORD', 'KEYCLOAK_PLATFORM_REALM', 'KEYCLOAK_AUDIENCE'])
      assert.deepEqual(env[name], cp.env.find(e => e.name === name), name);
    assert.deepEqual(JSON.parse(env.FUNCTIONS_POOLS.value), two);
  }
  assert.doesNotMatch(JSON.stringify(find(withTwo, 'Job', 'in-falcone-alpha-proof-seed')), /alpha-functions-pool/);
});

const controlPlanePod = rendered => rendered.objects.find(o => o.kind === 'Deployment'
  && o.spec.template.spec.containers.some(c => c.name === 'control-plane')).spec.template.spec;
const registrationPod = rendered => find(rendered, 'Job', 'in-falcone-alpha-functions-pools-registration').spec.template.spec;

test('the registration Job pulls its image with the control plane\'s registry credentials', () => {
  const rendered = render(umbrellaChart, [...args, ...pools(one),
    '--set-json', 'global.imagePullSecrets=["registry-a",{"name":"registry-b"}]',
    '--set-json', 'global.privateRegistry.pullSecretNames=["registry-a","registry-c"]']);
  const expected = ['registry-a', 'registry-b', 'registry-c'].map(name => ({ name }));
  assert.deepEqual(registrationPod(rendered).imagePullSecrets, expected);
  assert.deepEqual(controlPlanePod(rendered).imagePullSecrets, expected);
});

test('with transport security the registration Job verifies PostgreSQL with the control plane\'s TLS settings and CA', () => {
  const overlay = ['-f', resolve(umbrellaChart, '../../deploy/kind/values-production.yaml')];
  const custom = ['--set', 'controlPlane.transportSecurityClient=true', '--set-json', `global.transportSecurity=${JSON.stringify({
    enabled: true, caSecretName: 'custom-ca', caMountPath: '/custom/tls',
    env: [{ name: 'PGSSLMODE', value: 'verify-full' }, { name: 'PGSSLROOTCERT', value: '/custom/tls/ca.crt' },
      { name: 'PGHOST', value: 'postgres-tls.example' }] })}`];
  for (const [extra, secretName, mountPath] of [[overlay, 'falcone-transport-ca', '/etc/falcone/tls'], [custom, 'custom-ca', '/custom/tls']]) {
    const rendered = render(umbrellaChart, [...args, ...pools(one), ...extra]);
    const pod = registrationPod(rendered);
    const [job] = pod.containers;
    const cp = controlPlanePod(rendered).containers.find(c => c.name === 'control-plane');
    // A later entry overrides an earlier one in the control plane; the Job lists each name once.
    const effective = Object.fromEntries(cp.env.map(e => [e.name, e]));
    const names = job.env.map(e => e.name);
    assert.equal(new Set(names).size, names.length);
    for (const name of ['PGHOST', 'PGSSLMODE', 'PGSSLROOTCERT', 'KEYCLOAK_BASE_URL'])
      assert.deepEqual(job.env.find(e => e.name === name), effective[name], name);
    assert.equal(job.env.find(e => e.name === 'PGSSLMODE').value, 'verify-full');
    assert.deepEqual(job.env.find(e => e.name === 'NODE_EXTRA_CA_CERTS'),
      extra === overlay ? { name: 'NODE_EXTRA_CA_CERTS', value: '/etc/falcone/tls/ca.crt' } : undefined);
    assert.equal(names.some(name => /^(MONGO|KAFKA|STORAGE)_/.test(name)), false);
    assert.deepEqual(job.volumeMounts.find(m => m.name === 'falcone-transport-ca'), { name: 'falcone-transport-ca', mountPath, readOnly: true });
    assert.deepEqual(pod.volumes.find(v => v.name === 'falcone-transport-ca').secret, { secretName });
  }
  const plain = registrationPod(withOne);
  assert.equal(plain.imagePullSecrets, controlPlanePod(withOne).imagePullSecrets);
  assert.equal(plain.containers[0].env.some(e => /^PGSSL/.test(e.name)), false);
  assert.equal(plain.volumes.some(v => v.name === 'falcone-transport-ca'), false);
});

// Stateful stand-ins for the control plane image's tenant-store and kc-admin.
function platform() {
  const workspaces = two.map(p => ({ id: p.workspaceId, tenant_id: p.tenantId, slug: `slug-${p.name}` }));
  const tenants = two.map(p => ({ id: p.tenantId, slug: `slug-${p.tenantId}`, status: 'active' }));
  const rows = [], clients = new Map(), calls = [];
  const byId = id => [...clients.values()].find(c => c.id === id);
  const invalidated = [];
  const db = { query: async (_, [createdBy]) => ({ rows: rows.filter(r => r.created_by === createdBy) }) };
  const store = {
    getWorkspace: async (_, id) => workspaces.find(w => w.id === id || w.slug === id) ?? null,
    getTenant: async (_, id) => tenants.find(t => t.id === id || t.slug === id) ?? null,
    listServiceAccounts: async (_, id) => ({ items: rows.filter(r => r.workspace_id === id) }),
    insertServiceAccount: async (_, a) => { calls.push('insert'); rows.push({ id: a.id, created_by: a.createdBy,
      workspace_id: a.workspaceId, tenant_id: a.tenantId, iam_realm: a.iamRealm, kc_client_id: a.kcClientId, status: 'active' }); },
    markServiceAccountCredentialsInvalidated: async (_, id) => { invalidated.push(rows.find(r => r.id === id).workspace_id); },
  };
  const kc = {
    findClient: async (_, clientId) => clients.get(clientId) ?? null,
    createConfidentialClient: async (realm, c) => { clients.set(c.clientId, { ...c, realm, id: `uuid-${c.clientId}` }); return `uuid-${c.clientId}`; },
    ensureClientDefaultScope: async (_, id, scope) => { byId(id).scope = scope; },
    setClientEnabled: async (_, id, enabled) => { calls.push(`enabled:${enabled}`); byId(id).enabled = enabled; },
    deleteClient: async (_, id) => { calls.push('delete'); clients.delete(byId(id).clientId); },
  };
  // Keycloak's two HTTP endpoints, so the real credential calls run against the same clients.
  const request = async (url, { method, body }) => {
    if (method === 'PUT') { byId(url.split('/').pop()).secret = JSON.parse(body).secret; return { ok: true }; }
    if (body.get('grant_type') === 'password') return { ok: true, json: async () => ({ access_token: 'admin' }) };
    const client = clients.get(body.get('client_id'));
    return { ok: Boolean(client?.enabled && client.secret === body.get('client_secret')) };
  };
  const credentials = keycloakCredentials({ KEYCLOAK_BASE_URL: 'http://keycloak:8080' }, request);
  return { workspaces, tenants, rows, clients, calls, invalidated, db, request, store, kc,
    context: { db, store, kc, credentials, realm: 'in-falcone-platform', audience: 'in-falcone-api' } };
}
const secrets = { alpha: '1'.repeat(64), beta: '2'.repeat(64) };
const readSecret = async pool => secrets[pool.name];
// Token issue as Keycloak does it for this client, then the claims the hardcoded mappers add.
const tokenFor = async (world, pool, secret) => {
  let token;
  await acquire({ read: async path => path === '/settings/settings.json' ? JSON.stringify(settings)
    : path === '/ids/ids.json' ? JSON.stringify(pool) : Buffer.from(secret),
  request: async (_, { body }) => {
    const client = world.clients.get(body.get('client_id'));
    if (!client?.enabled || !client.serviceAccountsEnabled || client.secret !== body.get('client_secret')) return { ok: false };
    const claims = { azp: client.clientId };
    for (const { protocolMapper, config } of client.protocolMappers) {
      if (protocolMapper === 'oidc-hardcoded-claim-mapper') claims[config['claim.name']] = config['claim.value'];
      if (protocolMapper === 'oidc-audience-mapper') claims.aud = config['included.custom.audience'];
    }
    return { ok: true, json: async () => ({ token_type: 'Bearer', access_token: JSON.stringify(claims) }) };
  },
  write: async (_, value) => { token = JSON.parse(value); } });
  return token;
};

test('registration: each pool gets a client with its own secret and workspace claims, and the registry row Falcone requires', async () => {
  const world = platform(), lines = [];
  await register(two, { ...world.context, readSecret, log: line => lines.push(line) });
  for (const pool of two) {
    const clientId = `sa-alpha-proof-fetcher-${pool.workspaceId}`;
    assert.deepEqual(await tokenFor(world, pool, secrets[pool.name]),
      { azp: clientId, tenant_id: pool.tenantId, workspace_id: pool.workspaceId, aud: 'in-falcone-api' });
    assert.deepEqual(world.rows.filter(r => r.kc_client_id === clientId).map(({ id, created_by, ...row }) => row),
      [{ workspace_id: pool.workspaceId, tenant_id: pool.tenantId, iam_realm: 'in-falcone-platform', kc_client_id: clientId, status: 'active' }]);
    const client = world.clients.get(clientId);
    assert.deepEqual([client.realm, client.standardFlowEnabled, client.scope], ['in-falcone-platform', false, 'basic']);
  }
  // The client is enabled only after its revocation handle is stored.
  assert.deepEqual(world.calls, ['insert', 'enabled:true', 'insert', 'enabled:true']);
  // Cross-workspace: one pool's secret opens nothing of the other.
  await assert.rejects(tokenFor(world, two[0], secrets.beta), /token refused/);
  await assert.rejects(tokenFor(world, two[1], secrets.alpha), /token refused/);
  assert.doesNotMatch(lines.join(), /1{64}|2{64}/);
  // A rerun reuses both records.
  await register(two, { ...world.context, readSecret, log: line => lines.push(line) });
  assert.equal(world.rows.length, 2);
  assert.deepEqual(lines.slice(-2), ['pool alpha: reused', 'pool beta: reused']);
});

test('registration refuses another tenant\'s workspace, the alpha-proofs tenant, slugs and foreign or revoked identities', async () => {
  const [pool] = two;
  const attempt = (world, entry = pool, secret = secrets.alpha) => registerPool(entry, { ...world.context, secret });
  const refusedWith = async (world, pattern, entry, secret) => {
    const before = [world.rows.length, world.clients.size];
    await assert.rejects(attempt(world, entry, secret), pattern);
    assert.deepEqual([world.rows.length, world.clients.size], before);
  };
  await refusedWith(platform(), /does not belong/, { ...pool, tenantId: two[1].tenantId });
  await refusedWith(platform(), /does not belong/, { ...pool, workspaceId: 'slug-alpha' });
  await refusedWith(platform(), /credential/, pool, 'short');
  let world = platform();
  world.tenants[0].slug = 'alpha-proofs';
  await refusedWith(world, /existing pool/);
  world = platform();
  world.tenants[0].status = 'suspended';
  await refusedWith(world, /not active/);
  world = platform();
  await attempt(world);
  world.rows[0].status = 'revoked';
  await refusedWith(world, /registry row/);
  world.rows[0].status = 'active';
  world.clients.values().next().value.protocolMappers[1].config['claim.value'] = two[1].workspaceId;
  await refusedWith(world, /bound elsewhere/);
  world = platform();
  await attempt(world);
  world.rows.length = 0;
  await refusedWith(world, /unregistered client/);
});

test('registration recovers its own partial state and reports every pool without provider detail', async () => {
  const world = platform();
  const { insertServiceAccount } = world.store;
  world.store.insertServiceAccount = async () => { throw new Error('private database detail'); };
  const lines = [];
  await assert.rejects(register(two, { ...world.context, readSecret, log: line => lines.push(line) }), /2 pool registration/);
  assert.deepEqual(lines, ['pool alpha: registration failed', 'pool beta: registration failed']);
  for (const client of world.clients.values()) assert.equal(client.enabled, false);
  world.store.insertServiceAccount = insertServiceAccount;
  await register(two, { ...world.context, readSecret, log: () => {} });
  assert.equal(world.calls.filter(c => c === 'delete').length, 2);
  assert.equal(world.rows.length, 2);
});

test('the Job entry point uses the control plane image\'s modules, mounted secrets and rendered environment', async () => {
  const world = platform(), loaded = [], reads = [];
  let ended = false;
  const modules = { '/app/kc-admin.mjs': { kcAdmin: world.kc }, '/app/tenant-store.mjs': world.store,
    '/app/transport-security.mjs': { withPostgresSsl: config => config } };
  world.db.end = async () => { ended = true; };
  await main({ KEYCLOAK_BASE_URL: 'http://keycloak:8080', FUNCTIONS_POOLS: JSON.stringify(two), KEYCLOAK_PLATFORM_REALM: 'in-falcone-platform', KEYCLOAK_AUDIENCE: 'in-falcone-api' }, {
    load: async path => { loaded.push(path); return modules[path]; },
    require: () => ({ Pool: class { constructor() { return world.db; } } }), request: world.request,
    read: async path => { reads.push(path); return secrets[path.split('/')[2]]; }, log: () => {} });
  assert.deepEqual(loaded, Object.keys(modules));
  assert.deepEqual(reads, ['/pool-secrets/alpha/value', '/pool-secrets/beta/value']);
  const mounts = find(withTwo, 'Job', 'in-falcone-alpha-functions-pools-registration').spec.template.spec.containers[0].volumeMounts;
  for (const path of reads) assert.ok(mounts.some(m => path === `${m.mountPath}/value` && m.readOnly));
  assert.equal(world.rows.length, 2);
  assert.equal(ended, true);
});

test('reassigning a pool name: the new workspace gets other credential names and its secret cannot act as the old one', async () => {
  const [a] = one, b = { ...two[1], name: a.name };
  const after = render(umbrellaChart, [...args, ...pools([b])]);
  const names = rendered => {
    const secret = find(rendered, 'Deployment', base(a.name)).spec.template.spec.volumes.find(v => v.name === 'fetch-secret').secret.secretName;
    const external = rendered.objects.find(o => o.kind === 'ExternalSecret' && o.spec.target.name === secret);
    return [secret, external.metadata.name, external.spec.data[0].remoteRef.key];
  };
  names(withOne).forEach((name, i) => assert.notEqual(names(after)[i], name));
  assert.doesNotMatch(after.text, new RegExp(key(a)));

  const world = platform(), lines = [];
  const context = { ...world.context, log: line => lines.push(line) };
  await register([a], { ...context, readSecret: async () => secrets.alpha });
  await register([b], { ...context, readSecret: async () => secrets.beta });
  await assert.rejects(tokenFor(world, a, secrets.beta), /token refused/);
  await assert.rejects(tokenFor(world, a, secrets.alpha), /token refused/);
  assert.equal((await tokenFor(world, b, secrets.beta)).workspace_id, b.workspaceId);
  assert.deepEqual(world.invalidated, [a.workspaceId]);
  assert.ok(lines.includes(`removed workspace ${a.workspaceId}: fetch client disabled`));
});

test('registration reconciles a renamed pool or a changed secret, and fails when no token is issued', async () => {
  const world = platform(), [pool] = two, next = '3'.repeat(64);
  const context = { ...world.context, log: () => {} };
  await register([pool], { ...context, readSecret: async () => secrets.alpha });
  await register([{ ...pool, name: 'renamed' }], { ...context, readSecret: async () => next });
  assert.ok(await tokenFor(world, pool, next));
  await assert.rejects(tokenFor(world, pool, secrets.alpha), /token refused/);
  assert.deepEqual(world.invalidated, []);
  // Drift in Keycloak itself.
  world.clients.values().next().value.secret = 'f'.repeat(64);
  await register([pool], { ...context, readSecret: async () => next });
  assert.ok(await tokenFor(world, pool, next));
  // An update Keycloak does not apply is not reported as success.
  const lines = [];
  const credentials = { ...world.context.credentials, setClientSecret: async () => {} };
  await assert.rejects(register([pool], { ...context, credentials, log: line => lines.push(line), readSecret: async () => secrets.beta }), /1 pool/);
  assert.deepEqual(lines, ['pool alpha: token issuance failed']);
});

test('removed pools are disabled, not deleted, down to an empty list; other identities are untouched', async () => {
  const world = platform(), context = { ...world.context, readSecret, log: () => {} };
  await register(two, context);
  const foreign = 'sa-alpha-proof-fetcher-alpha-workspace';
  world.clients.set(foreign, { clientId: foreign, id: 'uuid-foreign', enabled: true });
  world.rows.push({ id: 'foreign', created_by: 'seed', workspace_id: 'alpha-workspace', tenant_id: 'proofs',
    iam_realm: 'in-falcone-platform', kc_client_id: foreign, status: 'active' });
  await register([two[0]], context);
  assert.ok(await tokenFor(world, two[0], secrets.alpha));
  await assert.rejects(tokenFor(world, two[1], secrets.beta), /token refused/);
  await register([], context);
  await assert.rejects(tokenFor(world, two[0], secrets.alpha), /token refused/);
  assert.equal(world.clients.size, 3);
  assert.equal(world.clients.get(foreign).enabled, true);
  assert.ok(!world.invalidated.includes('alpha-workspace'));
  assert.equal(world.calls.filter(c => c === 'delete').length, 0);
  // Added again, the same registration works again.
  await register(two, context);
  assert.ok(await tokenFor(world, two[1], secrets.beta));
  // A failed disable fails the Job.
  world.kc.setClientEnabled = async () => { throw new Error('private provider detail'); };
  await assert.rejects(register([], context), /2 removed client/);
});

test('the retirement flag renders only the Job for an empty list, and is off by default', () => {
  const flag = ['--set', 'global.functionsPoolsRetire=true', ...pools([])];
  assert.equal(render(umbrellaChart, [...args, '--set', 'global.functionsPoolsRetire=false', ...pools([])]).text, none.text);
  const retiring = render(umbrellaChart, [...args, ...flag]);
  const id = o => `${o.kind}/${o.metadata.name}`;
  const before = new Set(none.objects.map(id));
  assert.deepEqual(retiring.objects.map(id).filter(o => !before.has(o)).sort(), [
    'ConfigMap/in-falcone-alpha-functions-pools-scripts', 'Job/in-falcone-alpha-functions-pools-registration',
    'ServiceAccount/in-falcone-alpha-functions-pools-registration']);
  for (const object of none.objects) assert.deepEqual(retiring.objects.find(o => id(o) === id(object)), object, id(object));
  const job = find(retiring, 'Job', 'in-falcone-alpha-functions-pools-registration').spec.template.spec;
  assert.equal(job.containers[0].env.find(e => e.name === 'FUNCTIONS_POOLS').value, '[]');
  assert.deepEqual(job.volumes.map(v => v.name), ['scripts']);
  refused([...flag, '--set', 'global.functionBuilds.enabled=false', '--set', 'temporal.enabled=true', '--set', 'global.alphaFunctions.enabled=false'], /requires alphaFunctions/);
  refused([...flag, '--skip-schema-validation', '--set', 'global.functionBuilds.enabled=false', '--set', 'temporal.enabled=true', '--set', 'global.environment=production'], /production scope/);
});
