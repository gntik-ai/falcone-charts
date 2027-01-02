import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { generateKeyPairSync, createPrivateKey } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { provisionRoles } from '../../../charts/in-falcone/files/alpha-workflow/roles.mjs';
import { runMigration } from '../../../charts/in-falcone/files/alpha-workflow/migrate.mjs';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { render, run, assertSuccess, umbrellaChart, workloadPodSpecs, allContainers, sha256 } from '../fixtures/blackbox.mjs';
import { proofScope, configure, realmTrust } from '../../../charts/in-falcone/files/alpha-workflow/configure.mjs';
import { refreshOnce, refresh } from '../../../charts/in-falcone/files/alpha-workflow/refresh.mjs';

const files = resolve(umbrellaChart, 'files/alpha-workflow');
const args = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(n => ['-f', resolve(umbrellaChart, `values/${n}.yaml`)]).concat(['--set', 'temporal.enabled=true']);
const staging = render(umbrellaChart, args);
const objects = staging.objects;
const named = (kind, name) => objects.find(o => o.kind === kind && o.metadata.name === name);
const deployment = role => named('Deployment', `falcone-bbx-alpha-workflow-${role}`);
const pod = role => deployment(role).spec.template.spec;
const wave = object => Number(object.metadata.annotations?.['argocd.argoproj.io/sync-wave'] ?? 0);
const engineImage = 'ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:ad2b45eebf696f6ade8f0767540282a4f0522ec28c20c7f75c25ddedc562dfa1';
// The engine before this change: the documented way back, no longer rendered.
const previousBetaEngineImage = 'ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:a4f7f1ef4d946822e4acd5549a6251dc73de3e070e0d6332b5cbfcfe6c12b4b9';
// The worker's init stays on the previous engine so the upgrade does not restart the worker.
const workerHelperImage = 'ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:1fefafd141b6d029f1fa0b5a3880f702877590b7ab2728bbe24bd0ccde78f039';
const workerImage = 'ghcr.io/gntik-ai/falcone-workflow-alpha-worker@sha256:35ed6275b9549c374e15f89d9631e580de7e8aa52e9d4f068eb7ae96cb06bed7';
const migration = named('Job', 'in-falcone-alpha-workflow-migrate-0d48a35a57b2');
const settings = JSON.parse(named('ConfigMap', 'in-falcone-alpha-workflow-settings').data['identity.json']);
const registration = named('Job', 'in-falcone-alpha-functions-pools-registration');
const executor = objects.find(o => o.kind === 'Deployment' && o.spec.template.spec.containers.some(c => c.name === 'control-plane-executor'));

test('beta upgrade creates a new migration Job before replacing engine and worker', () => {
  const upgraded = render(umbrellaChart, [...args, '--is-upgrade']).objects;
  const job = upgraded.find(o => o.kind === 'Job' && o.metadata.name === migration.metadata.name);
  assert.ok(job);
  // A new name avoids patching the previous completed Job's immutable pod template.
  for (const previous of ['d68c5a93f3b5', 'df048b7ba63e', '2f787f90648e', 'c12f4ac88e43', 'ff8da1c08e30', 'fbc5be1bf757', 'b6f6b1d5c810']) {
    assert.equal(upgraded.some(o => o.metadata.name === `in-falcone-alpha-workflow-migrate-${previous}`), false);
  }
  assert.equal(job.metadata.name, 'in-falcone-alpha-workflow-migrate-0d48a35a57b2');
  assert.equal(wave(job), 3);
  for (const c of [...job.spec.template.spec.initContainers, ...job.spec.template.spec.containers]) {
    assert.equal(c.image, engineImage);
  }
  assert.equal(job.spec.template.spec.initContainers.length + job.spec.template.spec.containers.length, 2);
  for (const role of ['engine', 'worker']) {
    const d = upgraded.find(o => o.kind === 'Deployment' && o.metadata.name === deployment(role).metadata.name);
    assert.ok(wave(job) < wave(d));
    assert.equal(d.spec.template.spec.containers.find(c => c.name === role).image, role === 'engine' ? engineImage : workerImage);
  }
});

test('beta images stay confined to workflow workloads and Functions scripts keep their pin', () => {
  const previousEngineImage = 'ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:9e951e3fdb6f90ca2890f7ccdbd6297910639ee4c4969101964924f4e2a36a68';
  const containers = allContainers(objects);
  for (const {object, container} of containers) {
    const context = `${object.kind}/${object.metadata.name}: ${container.name}`;
    if (container.image === engineImage) {
      assert.ok([migration, deployment('engine')].includes(object), context);
    }
    if (container.image === workerHelperImage) {
      assert.equal(object, deployment('worker'), context);
      assert.equal(container.name, 'wait-for-proof-ids', context);
    }
    if (container.image === workerImage) assert.equal(object, deployment('worker'), context);
  }
  // The pool registration Job is the exception: it runs the control-plane image.
  const controlPlaneImage = containers.find(({container}) => container.name === 'control-plane').container.image;
  for (const c of registration.spec.template.spec.containers) assert.equal(c.image, controlPlaneImage);
  const functionsScripts = containers.filter(({object, container}) =>
    object !== registration
    && object.metadata.name.includes('alpha-functions')
    && container.command?.[0] === 'node');
  assert.ok(functionsScripts.length > 0, 'Functions Node script containers must be present');
  for (const {object, container} of functionsScripts) {
    assert.equal(container.image, previousEngineImage, `${object.metadata.name}: ${container.name}`);
  }
});

test('the older engine stays only in the worker init and the previous one only as the documented way back', () => {
  const previous = workerHelperImage.split('@')[1];
  assert.deepEqual(allContainers(objects).filter(({container}) => container.image.endsWith(previous))
    .map(({object, container}) => [object, container.name]), [[deployment('worker'), 'wait-for-proof-ids']]);
  assert.equal(staging.text.split(previous).length, 2);
  const docs = readFileSync(resolve(umbrellaChart, 'docs/alpha-workflow.md'), 'utf8');
  const rollback = docs.indexOf('Rollback must update');
  assert.ok(rollback > 0);
  assert.ok(docs.slice(rollback).includes(previousBetaEngineImage));
  assert.ok(docs.slice(rollback).includes('in-falcone-alpha-workflow-migrate-b6f6b1d5c810'));
  assert.equal(staging.text.includes(previousBetaEngineImage.split('@')[1]), false);
  assert.equal(docs.includes('in-falcone-alpha-workflow-migrate-d68c5a93f3b5'), false);
});

// SHA-256 of each rendered document before the engine of commit 2f787f90648e (#196);
// the engine of commit c12f4ac88e43 (#201) keeps the same bytes.
// The original worker and alpha Functions pool must retain their bytes. #204 intentionally
// rolls the named Functions pools; their current bytes are recorded separately below.
const unchanged = {
  'Deployment/falcone-bbx-alpha-functions-pool-beta': '89cc6eb6f1d8af16636884df64fb7959c0fb1e3e43949403339596e2c0e1f6d8',
  'Deployment/falcone-bbx-alpha-functions': 'd1de6dd8e2a4d77331b409c940fdabe5327640903e20065a3402bd3eb491b1d9',
  'Deployment/falcone-bbx-alpha-workflow-worker': '685a34c017210d5dfa1c63a451c0ed17e2320f3319ca7a75c3813a1f290a2969',
  'Job/in-falcone-alpha-functions-pools-registration': 'bb315f902243f7daf77d32872ad73015e78797e0079e4b62a6aecc7a958b2bfe',
  'Job/in-falcone-alpha-functions-ca-publisher': '74dc568a4cbdb5d1c548f57302ee8ef1ccc20c230d0a9d5e88fafa5cb0a0b727',
  'function-build-upload-tls': '425143cd7d732857867de6f6cd977b7004d05d1bed27be21f496e870441a1f4a',
};

// The named pool's hash includes #206's progress deadline, component-sync startupProbe and settings checksum.
// #200, #206, #210, #215 and #230 move the Functions pools from worker 0.2.2 to 0.2.8. That reference and the named worker CPU limit
// are restored before hashing the recorded bytes.
const functionsWorker = digest => `docker.io/gntik/falcone-serverless-worker@sha256:${digest}`;
const recordedFunctionsWorker = functionsWorker('8b6aef81f474791785dcca3068892d7563e21957f200635aaed4bcfc0a7a42c3');
const currentFunctionsWorker = functionsWorker('0b9d362ad88fac3076c53014b748a6d7b67650748c5dc894e849dcdaf1ae018c');

test('the original worker and alpha pool keep their bytes; named pools include the RC1 rollout settings', () => {
  assert.equal(staging.text.includes(recordedFunctionsWorker), false);
  assert.deepEqual(unchangedHashes(), unchanged);
});

function unchangedHashes() {
  const controlPlaneImage = allContainers(objects).find(({container}) => container.name === 'control-plane').container.image;
  const workloads = workloadPodSpecs(objects).map(({object}) => object).filter(o =>
    o === deployment('worker') || o.metadata.name.includes('alpha-functions'));
  const documents = staging.text.split(/^---\n/m);
  const hashes = Object.fromEntries(workloads.map(({kind, metadata}) => {
    const matches = documents.filter(d => d.split('\n').includes(`kind: ${kind}`) && d.split('\n').includes(`  name: ${metadata.name}`));
    assert.equal(matches.length, 1, `${kind}/${metadata.name}`);
    let document = matches[0];
    if (metadata.name === 'falcone-bbx-alpha-functions-pool-beta') {
      const port = ', {name: metrics, containerPort: 9090}';
      assert.equal(document.split(port).length - 1, 1, 'named pool adds exactly one metrics port');
      document = document.replace(port, '');
      assert.equal(document.split('limits: {cpu: "4", memory: 3Gi').length - 1, 1);
      document = document.replace('limits: {cpu: "4", memory: 3Gi', 'limits: {cpu: "2", memory: 3Gi');
    }
    // The registration Job follows the control-plane release, which changes on its own.
    return [`${kind}/${metadata.name}`, sha256(document.replaceAll(controlPlaneImage, 'CONTROL_PLANE_IMAGE')
      .replaceAll(currentFunctionsWorker, recordedFunctionsWorker))];
  }));
  // The control-plane's Functions relay uses the Functions pin; the rest of that Deployment is not Functions'.
  const relay = allContainers(objects).find(({container}) => container.name === 'function-build-upload-tls').container;
  hashes['function-build-upload-tls'] = sha256(JSON.stringify(relay));
  return hashes;
}

test('alpha workloads use only the recorded digests, no hooks, HTTP readiness and migration first', () => {
  const refs = allContainers([migration, deployment('engine'), deployment('worker')]);
  assert.ok(refs.length >= 7);
  for (const {object, container} of refs) {
    const worker = object === deployment('worker');
    const expected = container.name === 'wait-for-proof-ids' && worker ? workerHelperImage
      : ['worker', 'invoke-credential-refresher'].includes(container.name) ? workerImage : engineImage;
    assert.equal(container.image, expected, `${object.metadata.name}: ${container.name}`);
  }
  for (const o of [migration, deployment('engine'), deployment('worker')]) {
    assert.equal(o.metadata.annotations?.['helm.sh/hook'], undefined);
    assert.equal(o.metadata.annotations?.['argocd.argoproj.io/hook'], undefined);
    const spec = o.spec.template.spec;
    assert.equal(spec.automountServiceAccountToken, false);
    assert.equal(spec.securityContext.runAsNonRoot, true);
    assert.equal(spec.securityContext.seccompProfile.type, 'RuntimeDefault');
    for (const c of [...(spec.initContainers ?? []), ...spec.containers]) {
      assert.equal(c.securityContext.readOnlyRootFilesystem, true);
      assert.equal(c.securityContext.allowPrivilegeEscalation, false);
      assert.deepEqual(c.securityContext.capabilities.drop, ['ALL']);
    }
  }
  assert.ok(wave(migration) < wave(deployment('engine')));
  assert.ok(wave(migration) < wave(deployment('worker')));
  assert.deepEqual(pod('engine').containers[0].readinessProbe.httpGet, { path: '/readyz', port: 'health' });
  assert.match(readFileSync(resolve(files, 'migrate.mjs'), 'utf8'), /launch\('node', \['dist\/alpha\/migrate-cli.js'\]/);
  assert.equal(pod('engine').containers[0].env.find(e => e.name === 'FW_DB_RUNTIME_USER').value, 'alpha_workflow_runtime');
  assert.equal(pod('worker').containers[0].env.find(e => e.name === 'FW_DB_RUNTIME_USER').value, 'alpha_workflow_runtime');
});

test('engine runtime password uses exactly one Secret reference and worker keeps file delivery', () => {
  const secretName = 'in-falcone-alpha-workflow-pg-runtime';
  const passwordInputs = role => pod(role).containers.find(c => c.name === role).env
    .filter(e => e.name.startsWith('FW_DB_RUNTIME_PASSWORD'));
  assert.deepEqual(passwordInputs('engine'), [{
    name: 'FW_DB_RUNTIME_PASSWORD',
    valueFrom: {secretKeyRef: {name: secretName, key: 'value'}},
  }]);
  for (const container of [...pod('engine').initContainers, ...pod('engine').containers]) {
    assert.equal((container.volumeMounts ?? []).some(m => m.name === 'runtime'
      || m.mountPath === '/var/run/secrets/falcone-workflow/db'), false);
  }
  assert.equal(pod('engine').volumes.some(v => v.secret?.secretName === secretName), false);
  assert.deepEqual(passwordInputs('worker'), [{
    name: 'FW_DB_RUNTIME_PASSWORD_FILE', value: '/var/run/secrets/falcone-workflow/db/value',
  }]);
  assert.deepEqual(pod('worker').containers.find(c => c.name === 'worker').volumeMounts
    .find(m => m.name === 'runtime'), {
    name: 'runtime', mountPath: '/var/run/secrets/falcone-workflow/db', readOnly: true,
  });
  assert.deepEqual(pod('worker').volumes.find(v => v.name === 'runtime'), {
    name: 'runtime', secret: {secretName, defaultMode: 0o440},
  });
  // The chart references the externally supplied password; it never renders its payload.
  assert.equal(named('Secret', secretName), undefined);
  assert.doesNotMatch(staging.text, /name: FW_DB_RUNTIME_PASSWORD\s+value:/);
  for (const role of ['engine', 'worker']) {
    const url = new URL(pod(role).containers[0].env.find(e => e.name === 'FW_DB_RUNTIME_URL').value);
    assert.equal(url.password, '');
  }
});

test('all mounted chart-owned dependencies precede alpha workloads and the executor', () => {
  for (const {object, podSpec} of workloadPodSpecs(objects).filter(({object}) =>
    [migration, executor, deployment('engine'), deployment('worker')].includes(object))) {
    for (const volume of podSpec.volumes ?? []) {
      const kind = volume.secret ? 'Secret' : volume.configMap ? 'ConfigMap' : null;
      if (!kind) continue;
      const name = volume.secret?.secretName ?? volume.configMap?.name;
      const resource = objects.find(o => (o.kind === kind && o.metadata.name === name)
        || (kind === 'Secret' && o.kind === 'ExternalSecret' && o.spec.target.name === name)
        || (kind === 'Secret' && o.kind === 'Certificate' && o.spec.secretName === name));
      // The seed creates ids.json; existing cluster-managed credentials need no new wave.
      if (resource) assert.ok(wave(resource) < wave(object), `${object.metadata.name}: ${kind}/${name}`);
    }
  }
  const tls = pod('engine').containers.find(c => c.name === 'tls-terminator');
  const scripts = tls.volumeMounts.find(m => m.mountPath === '/scripts');
  assert.equal(pod('engine').volumes.find(v => v.name === scripts.name).configMap.name, 'in-falcone-alpha-workflow-relay');
  const seed = named('Job', 'openbao-function-invocation-seed');
  assert.equal(seed.metadata.annotations['argocd.argoproj.io/hook'], 'Sync');
  for (const es of objects.filter(o => o.kind === 'ExternalSecret' && o.metadata.name.startsWith('alpha-workflow-'))) {
    assert.ok(wave(seed) < wave(es));
    assert.equal(es.metadata.annotations['helm.sh/hook'], undefined);
  }
});

test('sync runs the proof seed in wave 5 after control-plane and executor', () => {
  const controlPlane = objects.find(o => o.kind === 'Deployment'
    && o.spec.template.spec.containers.some(c => c.name === 'control-plane'));
  assert.ok(controlPlane);
  assert.equal(wave(executor), 3, 'executor must not wait for migration health');
  const seedWave = 5;
  for (const prerequisite of [controlPlane, executor]) assert.ok(wave(prerequisite) < seedWave);
  assert.equal(registration.metadata.annotations['argocd.argoproj.io/hook'], 'Sync');
  assert.deepEqual(objects.filter(o => wave(o) === seedWave).map(o => o.metadata.name).sort(), [registration.metadata.name, 'in-falcone-alpha-proof-seed'].sort());
  for (const role of ['engine', 'worker']) {
    assert.ok(wave(deployment(role)) > seedWave);
  }
  // Native CA publication and workflow migration precede the proof seed.
  assert.deepEqual(objects.filter(o => o.kind === 'Job'
    && /alpha|proof/i.test(o.metadata.name)).map(o => o.metadata.name).sort(), [migration.metadata.name, 'in-falcone-alpha-functions-ca-publisher', 'in-falcone-alpha-proof-seed', 'in-falcone-alpha-proof-flows', 'in-falcone-alpha-proof-python-functions', registration.metadata.name].sort());
});

test('private keys, database passwords and invoke-route mounts have separate consumers', () => {
  const consumers = secret => workloadPodSpecs(objects).filter(({podSpec}) => (podSpec.volumes ?? []).some(v => v.secret?.secretName === secret));
  assert.deepEqual(consumers('in-falcone-alpha-workflow-facade').map(x => x.object.metadata.name), [executor.metadata.name, 'in-falcone-alpha-proof-flows']);
  assert.deepEqual(consumers('in-falcone-alpha-workflow-pg-migration').map(x => x.object.metadata.name), [migration.metadata.name]);
  assert.deepEqual(consumers('in-falcone-alpha-workflow-invoke-route').map(x => x.object.metadata.name), [deployment('worker').metadata.name, 'in-falcone-alpha-proof-seed']);
  assert.deepEqual(consumers('in-falcone-alpha-workflow-worker').map(x => x.object.metadata.name), [deployment('worker').metadata.name]);
  const engineSecrets = pod('engine').volumes.flatMap(v => v.secret ? [v.secret.secretName] : []);
  for (const identity of ['facade', 'worker']) {
    assert.ok(engineSecrets.includes(`in-falcone-alpha-workflow-${identity}-public`));
    const es = named('ExternalSecret', `alpha-workflow-${identity}-public`);
    assert.deepEqual(es.spec.data.map(d => d.remoteRef.property), ['public-key']);
  }
  assert.equal(pod('worker').containers[0].volumeMounts.some(m => m.name === 'invoke-route'), false);
  assert.equal(executor.spec.template.spec.volumes.some(v => v.secret?.secretName === 'in-falcone-function-invocation'), false);
});

test('production and flag-off renders exclude every workflow alpha addition', () => {
  for (const values of [
    ['-f', resolve(umbrellaChart, 'values/prod.yaml')],
    [...args, '--set', 'global.environment=prod', '--set', 'global.functionBuilds.enabled=false', '--set-json', 'global.functionsPools=[]'],
    [...args, '--set', 'global.alphaBootstrap.enabled=false', '--set', 'global.functionBuilds.enabled=false', '--set-json', 'global.functionsPools=[]'],
  ]) {
    const result = render(umbrellaChart, [...values, '--set', 'global.nativeWorkflowWorker.enabled=false']);
    assert.doesNotMatch(result.text, /FLOWS_NATIVE_|alpha-workflow-|alpha\/workflow\/(?:worker|facade)/);
  }
  // #119 adds no client registration; the pre-existing #118 payload is unchanged.
  assert.doesNotMatch(named('ConfigMap', 'in-falcone-alpha-workflow-settings').data['refresh.mjs'], /admin\/realms|clientId.*create/);
});

test('ids ConfigMap is configurable, required only when enabled, and never created here', () => {
  for (const name of ['in-falcone-alpha-proof-ids', 'custom-proof-ids']) {
    const result = render(umbrellaChart, [...args, '--set', `global.alphaWorkflow.idsConfigMap=${name}`]);
    for (const role of ['engine', 'worker']) {
      const d = result.objects.find(o => o.kind === 'Deployment' && o.metadata.name.endsWith(`alpha-workflow-${role}`));
      const spec = d.spec.template.spec;
      const volume = spec.volumes.find(v => v.configMap?.name === name);
      assert.ok(volume);
      assert.equal(volume.configMap.optional, true);
      const mounts = [...spec.initContainers, ...spec.containers]
        .flatMap(c => c.volumeMounts ?? []).filter(m => m.name === volume.name);
      assert.ok(mounts.length > 0);
      for (const mount of mounts) {
        assert.equal(mount.subPath, undefined);
        assert.equal(mount.subPathExpr, undefined);
      }
      assert.equal(d.spec.template.spec.initContainers[0].name, 'wait-for-proof-ids');
    }
    assert.equal(result.objects.some(o => o.kind === 'ConfigMap' && o.metadata.name === name), false);
  }
  const invalid = run('helm', ['template', 'falcone', umbrellaChart, ...args, '--set-string', 'global.alphaWorkflow.idsConfigMap=']);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /idsConfigMap must be non-empty/);
  assertSuccess(run('helm', ['template', 'falcone', umbrellaChart, '--set-string', 'global.alphaWorkflow.idsConfigMap=']), 'empty ids name with flag off');
});

test('scope initialization waits for #2219 ids.json and renders exact engine and worker scopes', async () => {
  const ids = {tenantId: 'tenant-from-seed', workspaceId: 'workspace-from-seed', flowsWorkspaceId: 'other', namedWorkspaceId: 'named', functions: {}, namedFunctionIds: {}, allowList: []};
  assert.deepEqual(proofScope({...ids, flowsWorkspaceId: ids.workspaceId}), {tenantId: ids.tenantId, workspaceId: ids.workspaceId});
  assert.deepEqual(proofScope(ids), {tenantId: ids.tenantId, workspaceId: ids.flowsWorkspaceId});
  for (const invalid of [{}, {tenantId: 't'}, {tenantId: 't', workspaceId: ''}, {tenantId: 't', workspaceId: 'functions-only'}]) assert.throws(() => proofScope(invalid));
  for (const role of ['engine', 'worker']) {
    let attempts = 0, waits = 0, output;
    await configure({ALPHA_ROLE: role}, {
      read: async path => {
        if (path === '/ids/ids.json') { if (attempts++ === 0) throw new Error('not created'); return JSON.stringify(ids); }
        if (path === '/settings/identity.json') return JSON.stringify(settings);
        assert.match(path, /^\/public\/(facade|worker)\/public-key$/); return 'public-only';
      },
      wait: async delay => { assert.equal(delay, 5000); waits++; },
      write: async (path, data) => { assert.equal(path, `/config/${role}.json`); output = JSON.parse(data); },
      trust: async () => ({issuer: 'realm-issuer', audience: 'realm-audience', keyId: 'active-rs256', verificationKey: 'realm-public'}),
    });
    assert.equal(waits, 1);
    assert.deepEqual(output[role === 'engine' ? 'workerScope' : 'scope'], proofScope(ids));
    if (role === 'engine') {
      assert.equal(Object.hasOwn(output, 'hostedWorkerIdentity'), false);
      assert.deepEqual(Object.keys(output).sort(), ['facadeIdentity', 'invokeRouteSecret', 'workerIdentity', 'workerScope']);
      assert.deepEqual(output.facadeIdentity, {...settings.facadeIdentity, verificationKey: 'public-only'});
      assert.equal(Object.hasOwn(output.workerIdentity, 'actorSubject'), false);
    } else assert.equal(output.serviceCredentialTrust.audience, 'realm-audience');
  }
});

test('realm trust matches the active RS256 key rather than a passive JWKS key', async () => {
  const active = generateKeyPairSync('rsa', {modulusLength: 2048}).publicKey;
  const passive = generateKeyPairSync('rsa', {modulusLength: 2048}).publicKey;
  const pem = active.export({type: 'spki', format: 'pem'});
  const env = {KEYCLOAK_ISSUER: 'https://realm/realms/in-falcone-platform', KEYCLOAK_JWKS_URL: 'http://keycloak:8080/realms/in-falcone-platform/protocol/openid-connect/certs', KEYCLOAK_AUDIENCE: 'audience-from-falcone'};
  const issuer = 'http://keycloak:8080/realms/in-falcone-platform';
  const fetchRealm = async url => ({ok: true, json: async () => url.endsWith('/.well-known/openid-configuration')
    ? {issuer}
    : url.endsWith('/certs')
    ? {keys: [passive, active].map((key, i) => ({...key.export({format: 'jwk'}), kid: i ? 'active' : 'passive', alg: 'RS256', use: 'sig'}))}
    : {public_key: pem.replace(/-----[^\n]+-----|\s/g, '')} });
  const trust = await realmTrust(env, fetchRealm);
  await assert.rejects(realmTrust(env, async url => url.endsWith('/.well-known/openid-configuration')
    ? {ok: true, json: async () => ({})} : fetchRealm(url)), /REALM_NOT_READY/);
  assert.deepEqual(trust, {issuer, audience: env.KEYCLOAK_AUDIENCE, keyId: 'active', verificationKey: pem});
});

test('refresher writes atomically with mode 0400 in Memory and retries without a readiness dependency', async () => {
  const spec = pod('worker');
  assert.equal(spec.volumes.find(v => v.name === 'invoke').emptyDir.medium, 'Memory');
  const refresher = spec.containers.find(c => c.name === 'invoke-credential-refresher');
  assert.equal(refresher.readinessProbe, undefined);
  const worker = spec.containers.find(c => c.name === 'worker');
  assert.equal(worker.env.find(e => e.name === 'FWA_INVOKE_SECRET_FILE').value, '/invoke/credential');
  const issuer = 'http://keycloak:8080/realms/in-falcone-platform', audience = 'exact-audience';
  const encode = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  // Synthetic response held in process memory, never written by the test.
  const accessToken = `${encode({alg:'RS256', kid:'active'})}.${encode({iss:issuer, aud:audience, exp:400})}.synthetic`;
  const events = [];
  const config = {scope: proofScope({tenantId: 'seed-tenant', workspaceId: 'functions-workspace', flowsWorkspaceId: 'functions-workspace'}), serviceCredentialTrust: {issuer, audience, keyId: 'active'}};
  const dependencies = {
    env: {KEYCLOAK_JWKS_URL: 'http://keycloak:8080/realms/in-falcone-platform/protocol/openid-connect/certs'}, now: () => 100000,
    read: async path => path === '/config/worker.json' ? JSON.stringify(config) : 'synthetic-client-secret',
    fetchImpl: async (url, request) => {
      assert.equal(url, 'http://keycloak:8080/realms/in-falcone-platform/protocol/openid-connect/token');
      assert.equal(request.body.get('client_id'), 'sa-alpha-proof-invoker-functions-workspace');
      assert.equal(request.body.get('grant_type'), 'client_credentials');
      assert.equal(request.body.get('client_secret'), 'synthetic-client-secret');
      return {ok: true, json: async () => ({access_token: accessToken, expires_in: 300})};
    },
    remove: async path => events.push(['remove',path]),
    write: async (path, value, options) => { assert.equal(value, accessToken); events.push(['write',path, options]); },
    move: async (...paths) => events.push(['rename',...paths]),
  };
  assert.equal(await refreshOnce(dependencies), 210000);
  assert.deepEqual(events, [['remove','/invoke/credential.next'], ['write','/invoke/credential.next', {mode:0o400,flag:'wx'}], ['rename','/invoke/credential.next','/invoke/credential']]);
  await assert.rejects(refreshOnce({...dependencies, fetchImpl: async () => ({ok: false})}), /RETRY/);
  await assert.rejects(refreshOnce({...dependencies, read: async path => path === '/config/worker.json'
    ? JSON.stringify({...config, serviceCredentialTrust: {...config.serviceCredentialTrust, issuer: 'https://iam/realms/in-falcone-platform'}})
    : dependencies.read(path)}), /RETRY/);
  let retries = 0;
  await assert.rejects(refresh({once: async () => { retries++; throw new Error('client not seeded'); }, wait: async ms => { assert.equal(ms,5000); if(retries === 2) throw new Error('test complete'); }}), /test complete/);
  assert.equal(retries,2);
  assert.doesNotMatch(readFileSync(resolve(files, 'refresh.mjs'), 'utf8'), /console\.|process\.stdout|process\.stderr/);
  const policy = named('NetworkPolicy','falcone-bbx-alpha-workflow-worker');
  assert.ok(policy.spec.egress.some(rule => rule.to?.some(peer => peer.podSelector?.matchLabels?.['app.kubernetes.io/name'] === 'keycloak') && rule.ports.some(p => p.port === 8080)));
});

test('executor initializes the ef98c61 adapter from rendered FLOWS_NATIVE values', () => {
  const env = Object.fromEntries(executor.spec.template.spec.containers.find(c => c.name === 'control-plane-executor').env.filter(e => e.name.startsWith('FLOWS_NATIVE_')).map(e => [e.name,e.value]));
  for (const [field,suffix] of [['issuer','ISSUER'],['audience','AUDIENCE'],['caller','CALLER'],['keyId','KEY_ID']]) assert.equal(env[`FLOWS_NATIVE_${suffix}`],settings.facadeIdentity[field]);
  assert.equal(env.FLOWS_NATIVE_ALPHA, 'true');
  assert.deepEqual(JSON.parse(env.FLOWS_NATIVE_PLANS), []);
  assert.equal(new URL(env.FLOWS_NATIVE_URL).protocol, 'https:');
  const key = generateKeyPairSync('ed25519').privateKey;
  let initialized = false;
  const source = readFileSync(new URL('./workflow-backend-from-env.fixture.mjs', import.meta.url), 'utf8').replaceAll('export function ', 'function ');
  const factory = runInNewContext(source + '\nworkflowBackendFromEnv', {
    createBackendLocator: () => ({ensureSchema(){}}),
    createNativeRunStore: () => new Map(),
    createFlowStore: () => ({}),
    createNativeCohort: () => ({resolve(){},ensureSchema(){}}),
    createWorkflowBackend: ({native,nativeAlpha}) => {
      assert.equal(typeof native.start, 'function');
      assert.equal(typeof native.get, 'function');
      assert.equal(typeof native.acceptDefinition, 'function');
      assert.equal(nativeAlpha, true); initialized = true; return {};
    },
    createPrivateKey, URL,
    fetch: () => { throw new Error('initialization must not make a network request'); },
    readFileSync: path => { assert.equal(path,env.FLOWS_NATIVE_PRIVATE_KEY_FILE); return key.export({type:'pkcs8',format:'pem'}); },

  });
  const backend = factory(env);
  assert.equal(initialized,true);
  assert.equal(typeof backend.ensureSchema,'function');
  const ca = executor.spec.template.spec.initContainers.find(c => c.name === 'alpha-workflow-ca');
  // Parse the rendered JS, catching YAML escape mistakes before deployment.
  assert.doesNotThrow(() => new Function('require',ca.args[0]));
});


test('roles init converges separate unprivileged roles and the runtime receives no DDL', async () => {
  for (const existing of [false, true]) {
    const queries = [], connections = [];
    class Client {
      constructor(options) { connections.push(options); }
      async connect() {}
      async end() {}
      async query(sql, params) { queries.push({sql, params}); return {rowCount: Number(existing)}; }
    }
    await provisionRoles({Client, host: 'falcone-postgresql', read: async path => path.includes('POSTGRESQL') ? 'synthetic-admin' : path.includes('migration') ? 'synthetic-migration' : 'synthetic-runtime'});
    assert.deepEqual(connections.map(c => c.database), ['postgres','falcone_workflow_alpha']);
    assert.ok(connections.every(c => c.host === 'falcone-postgresql' && c.user === 'postgres'));
    for (const role of ['migration','runtime']) {
      assert.ok(queries.some(q => q.sql.startsWith(`ALTER ROLE alpha_workflow_${role} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`)));
      assert.equal(queries.some(q => q.sql === `CREATE ROLE alpha_workflow_${role}`), !existing);
    }
    assert.equal(queries.some(q => q.sql === 'CREATE DATABASE falcone_workflow_alpha OWNER alpha_workflow_migration'), !existing);
    assert.ok(queries.some(q => q.sql === 'GRANT CONNECT ON DATABASE falcone_workflow_alpha TO alpha_workflow_runtime'));
    assert.ok(queries.some(q => q.sql === 'REVOKE CREATE ON SCHEMA public FROM PUBLIC'));
    assert.ok(queries.some(q => q.sql === 'ALTER SCHEMA public OWNER TO alpha_workflow_migration'));
    assert.equal(queries.some(q => /GRANT .*CREATE.*alpha_workflow_runtime/.test(q.sql)), false);
  }
  class FailingClient { async connect() { throw new Error('database connection detail must not escape'); } async end() {} }
  await assert.rejects(provisionRoles({Client: FailingClient, read: async () => 'synthetic'}), {message: 'ALPHA_ROLES_FAILED'});
});

test('migration launches the pinned entry point with its own role and propagates completion', async () => {
  const child = new EventEmitter();
  const promise = runMigration({env: {ALPHA_DATABASE_URL: 'postgres://falcone-postgresql:5432/falcone_workflow_alpha'},
    read: async path => { assert.equal(path, '/migration/value'); return 'synthetic-migration'; },
    launch: (command, args, options) => {
      assert.equal(command, 'node'); assert.deepEqual(args,['dist/alpha/migrate-cli.js']);
      const url = new URL(options.env.FWA_MIGRATION_URL);
      assert.equal(url.username,'alpha_workflow_migration'); assert.equal(url.password,'synthetic-migration');
      assert.equal(options.env.FWA_RUNTIME_ROLE,'alpha_workflow_runtime');
      queueMicrotask(() => child.emit('exit',0)); return child;
    },
  });
  assert.equal(await promise,0);
  await assert.rejects(runMigration({read: async () => { throw new Error('sensitive input'); }}), {message:'ALPHA_MIGRATION_FAILED'});
});
