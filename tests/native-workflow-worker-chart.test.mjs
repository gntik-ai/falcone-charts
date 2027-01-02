import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';
import { render, run, assertSuccess, assertFailure, umbrellaChart } from './blackbox/fixtures/blackbox.mjs';
import { trustWorker, workerSettings } from '../charts/in-falcone/files/native-workflow-worker/configure.mjs';
import { probe, engineAccepts } from '../charts/in-falcone/files/native-workflow-worker/probe.mjs';

// Isolate the native worker mail contract; observability email has its own integration suite.
const valuesFiles = [...['staging', 'staging-cluster', 'staging-argocd'].flatMap(n => ['-f', resolve(umbrellaChart, `values/${n}.yaml`)]), '--set', 'global.observabilityAlertEmail.enabled=false'];
const on = ['--set', 'global.nativeWorkflowWorker.enabled=true'];
const off = ['--set', 'global.nativeWorkflowWorker.enabled=false'];
const roleJobOf = objects => objects.find(o => o.kind === 'Job' && o.metadata.name.startsWith('in-falcone-native-workflow-worker-role-'));
const enabled = render(umbrellaChart, valuesFiles);
const disabled = render(umbrellaChart, [...valuesFiles, ...off]);

const key = o => `${o.kind}/${o.metadata.name}`;
const find = (objects, kind, name) => {
  const found = objects.find(o => o.kind === kind && o.metadata.name === name);
  assert.ok(found, `${kind}/${name} is rendered`);
  return found;
};
const native = 'falcone-bbx-native-workflow-worker';
const deployment = find(enabled.objects, 'Deployment', native);
const pod = deployment.spec.template.spec;
const worker = pod.containers[0];
const env = Object.fromEntries(worker.env.map(e => [e.name, e]));
const controlPlane = find(enabled.objects, 'Deployment', 'falcone-bbx-control-plane').spec.template.spec;
const apiContainer = controlPlane.containers.find(c => c.name === 'control-plane');
const engine = find(enabled.objects, 'Deployment', 'falcone-bbx-alpha-workflow-engine').spec.template.spec;
const externalSecrets = new Map(enabled.objects.filter(o => o.kind === 'ExternalSecret').map(o => [o.spec.target.name, o]));

test('Argo CD staging enables the worker; standalone staging and chart defaults keep it off', () => {
  // staging.yaml keeps its historical image pins, which have no native command.
  const stagingOnly = render(umbrellaChart, ['-f', resolve(umbrellaChart, 'values/staging.yaml')]);
  for (const { text } of [stagingOnly, disabled]) assert.doesNotMatch(text, /native-workflow-worker/);
  assert.equal(enabled.text, render(umbrellaChart, [...valuesFiles, ...on]).text);
  assert.doesNotMatch(disabled.text, /native-workflow|alpha\/workflow\/native-worker|native-worker-trust|FLOW_FUNCTIONS|NATIVE_WORKER_ENGINE/i);
  // The chart default is off.
  const defaults = run('helm', ['template', 'falcone-bbx', umbrellaChart]);
  assertSuccess(defaults, 'default render');
  assert.doesNotMatch(defaults.stdout, /native-workflow-worker/);
  const before = new Map(disabled.objects.map(o => [key(o), o]));
  const added = enabled.objects.filter(o => !before.has(key(o))).map(key).sort();
  assert.deepEqual(added, [
    'ConfigMap/in-falcone-native-workflow-worker',
    `Deployment/${native}`,
    'ExternalSecret/native-workflow-worker',
    'ExternalSecret/native-workflow-worker-db',
    'ExternalSecret/native-workflow-worker-email',
    'ExternalSecret/native-workflow-worker-public',
    key(roleJobOf(enabled.objects)),
    `NetworkPolicy/${native}`,
    `PodDisruptionBudget/${native}`,
    `Service/falcone-bbx-flow-worker-metrics`,
    `ServiceAccount/${native}`,
  ].sort());
  const changed = enabled.objects.filter(o => before.has(key(o)) && JSON.stringify(o) !== JSON.stringify(before.get(key(o)))).map(key).sort();
  assert.deepEqual(changed, [
    'ConfigMap/falcone-bbx-prometheus-config',
    'ConfigMap/openbao-policy-function-invocation',
    'Deployment/falcone-bbx-alpha-workflow-engine',
    'Deployment/falcone-bbx-control-plane',
    'Job/openbao-function-invocation-seed',
    'NetworkPolicy/falcone-bbx-alpha-workflow-engine',
    'NetworkPolicy/falcone-bbx-kafka-internal-only',
    'NetworkPolicy/falcone-bbx-seaweedfs-internal-only',
  ]);
  assert.equal([...before.keys()].filter(k => !enabled.objects.some(o => key(o) === k)).length, 0);
});

test('production scope and a missing native engine are refused', () => {
  for (const [args, message] of [
    [[...valuesFiles, ...on, '--set', 'global.environment=prod'], /refused in production scope/],
    [['--set', 'global.nativeWorkflowWorker.enabled=true'], /requires the native Workflow engine/],
    [[...valuesFiles, '--set', 'global.nativeWorkflowWorker.extra=true'], /extra|additional/i],
  ]) {
    const result = run('helm', ['template', 'falcone-bbx', umbrellaChart, ...args]);
    assertFailure(result, args.join(' '));
    assert.match(result.stderr, message);
  }
});

test('the Deployment runs the native command with the other workers\' security settings', () => {
  assert.deepEqual(worker.command, ['node', 'dist/native-worker.js']);
  assert.match(worker.image, /in-falcone-workflow-worker[:@]/);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(find(enabled.objects, 'ServiceAccount', pod.serviceAccountName).automountServiceAccountToken, false);
  assert.equal(pod.securityContext.runAsNonRoot, true);
  assert.equal(pod.securityContext.seccompProfile.type, 'RuntimeDefault');
  for (const container of [...pod.initContainers, worker]) {
    assert.equal(container.securityContext.allowPrivilegeEscalation, false);
    assert.equal(container.securityContext.readOnlyRootFilesystem, true);
    assert.deepEqual(container.securityContext.capabilities, { drop: ['ALL'] });
  }
  assert.ok(pod.terminationGracePeriodSeconds * 1000 > Number(env.NATIVE_WORKER_GRACE_MS.value));
  assert.deepEqual(worker.livenessProbe.exec.command, ['node', '/scripts/probe.mjs', 'live']);
  assert.equal(worker.readinessProbe.httpGet.path, '/readyz');
  for (const section of ['requests', 'limits']) assert.deepEqual(Object.keys(worker.resources[section]).sort(), ['cpu', 'memory']);
});

test('settings agree between the worker, the engine and the control plane', () => {
  const identity = JSON.parse(find(enabled.objects, 'ConfigMap', 'in-falcone-native-workflow-worker').data['identity.json']);
  const alpha = JSON.parse(find(enabled.objects, 'ConfigMap', 'in-falcone-alpha-workflow-settings').data['identity.json']);
  assert.equal(env.NATIVE_WORKER_ENGINE_URL.value, 'https://falcone-bbx-alpha-workflow-engine.falcone-bbx.svc:8443');
  assert.equal(env.NATIVE_WORKER_AUDIENCE.value, alpha.workerIdentity.audience);
  for (const other of [alpha.facadeIdentity, alpha.workerIdentity]) assert.notEqual(identity.caller, other.caller);
  assert.notEqual(identity.invokeAudience, identity.audience);
  const api = Object.fromEntries(apiContainer.env.map(e => [e.name, e.value]));
  assert.equal(api.FUNCTIONS_INSTALLATION_SCOPE, 'non-production');
  assert.equal(apiContainer.env.filter(e => e.name === 'FUNCTIONS_INSTALLATION_SCOPE').length, 1);
  for (const [apiName, workerName] of [['FLOW_FUNCTIONS_ISSUER', 'NATIVE_WORKER_ISSUER'], ['FLOW_FUNCTIONS_AUDIENCE', 'NATIVE_WORKER_INVOKE_AUDIENCE'],
    ['FLOW_FUNCTIONS_CALLER', 'NATIVE_WORKER_CALLER'], ['FLOW_FUNCTIONS_KEY_ID', 'NATIVE_WORKER_KEY_ID']]) assert.equal(api[apiName], env[workerName].value);
  const mount = apiContainer.volumeMounts.find(m => api.FLOW_FUNCTIONS_PUBLIC_KEY_FILE.startsWith(`${m.mountPath}/`));
  assert.equal(controlPlane.volumes.find(v => v.name === mount.name).secret.secretName, 'in-falcone-native-workflow-worker-public');
  assert.equal(env.NATIVE_WORKER_INVOKE_URL.value, 'http://falcone-bbx-control-plane:8080');
  assert.deepEqual(engine.initContainers.map(c => c.name), ['wait-for-proof-ids', 'native-worker-trust']);
});

test('no task is served twice: the engine worker keeps its workspace, the native worker leaves it out', () => {
  const own = d => find(d.objects, 'Deployment', 'falcone-bbx-alpha-workflow-worker');
  // The engine's own worker is exactly as before; it stops at start with any other switch value.
  assert.deepEqual(own(enabled), own(disabled));
  assert.equal(own(enabled).spec.replicas, 1);
  assert.equal(own(enabled).spec.template.spec.containers[0].env.find(e => e.name === 'FW_ALPHA_FUNCTIONS_INVOKE').value, 'true');
  // The exclusion comes from the config file the init container writes; an env value would override it.
  assert.equal(env.NATIVE_WORKER_CONFIG_FILE.value, '/config/native.json');
  assert.equal(env.NATIVE_WORKER_EXCLUDE_FUNCTIONS_WORKSPACES, undefined);
  for (const container of [pod.initContainers[0], worker]) assert.equal(container.volumeMounts.find(m => m.mountPath === '/config').name, 'config');
  // Both read the workspace from the same ids.json.
  const idsOf = spec => spec.volumes.find(v => v.name === 'ids').configMap;
  assert.deepEqual(idsOf(pod), idsOf(own(enabled).spec.template.spec));
  // The flows-native proof runs as before.
  const proof = d => find(d.objects, 'Job', 'in-falcone-alpha-proof-flows-native');
  assert.deepEqual(proof(enabled), proof(disabled));
});

test('every reference resolves, and only the right side gets each half of the identity', () => {
  const references = spec => [
    ...(spec.volumes ?? []).flatMap(v => v.secret ? [['Secret', v.secret.secretName]] : v.configMap && !v.configMap.optional ? [['ConfigMap', v.configMap.name]] : []),
    ...[...(spec.initContainers ?? []), ...spec.containers].flatMap(c => (c.env ?? []).flatMap(e => e.valueFrom?.secretKeyRef ? [['Secret', e.valueFrom.secretKeyRef.name]] : [])),
  ];
  const certificates = enabled.objects.filter(o => o.kind === 'Certificate').map(o => o.spec.secretName);
  const job = roleJobOf(enabled.objects).spec.template.spec;
  // in-falcone-postgresql is created by the platform credential hook / platform ExternalSecret.
  for (const [kind, name] of [pod, job].flatMap(references)) {
    if (kind === 'ConfigMap') find(enabled.objects, 'ConfigMap', name);
    else assert.ok(externalSecrets.has(name) || certificates.includes(name) || name === 'in-falcone-postgresql', `Secret ${name} has a source`);
  }
  for (const [suffix, record, property] of [['', 'native-worker', 'private-key'], ['-public', 'native-worker', 'public-key'], ['-db', 'native-worker-db', 'value']]) {
    assert.deepEqual(externalSecrets.get(`in-falcone-native-workflow-worker${suffix}`).spec.data,
      [{ secretKey: property, remoteRef: { key: `alpha/workflow/${record}`, property } }]);
  }
  const secretsOf = spec => (spec.volumes ?? []).map(v => v.secret?.secretName);
  assert.ok(secretsOf(pod).includes('in-falcone-native-workflow-worker'));
  for (const spec of [engine, controlPlane]) assert.ok(!secretsOf(spec).includes('in-falcone-native-workflow-worker'));
  const policy = find(enabled.objects, 'ConfigMap', 'openbao-policy-function-invocation').data['alpha-workflow.hcl'];
  const seed = JSON.stringify(find(enabled.objects, 'Job', 'openbao-function-invocation-seed').spec);
  for (const record of ['native-worker', 'native-worker-db']) assert.ok(policy.includes(`secret/data/alpha/workflow/${record}"`));
  assert.match(seed, /for record in [^;]* native-worker native-worker-db; do/);
  assert.match(seed, /\[ \\"\$record\\" = native-worker \]; then/);
  // The record is stored as a key pair, and every rendered bootstrap script still parses.
  assert.match(seed, /\[ \\"\$record\\" != native-worker \] \|\| alpha_properties/);
  for (const container of find(enabled.objects, 'Job', 'openbao-function-invocation-seed').spec.template.spec.containers) {
    assertSuccess(run('bash', ['-n', '-c', container.args[0]]), `${container.name} syntax`);
  }
});

test('no render holds secret text', () => {
  for (const { text } of [enabled, disabled]) assert.doesNotMatch(text, /-----BEGIN [A-Z ]*PRIVATE KEY-----\n[A-Za-z0-9+/]/);
  for (const name of ['PGPASSWORD', 'FLOW_EXECUTION_TOKEN_SECRET']) assert.ok(env[name].valueFrom.secretKeyRef, name);
  assert.equal(env.PGUSER.value, 'falcone_native_worker');
});

test('network policies select the worker, engine, API, database, broker and storage pods', () => {
  const labelsOf = name => enabled.objects.filter(o => ['Deployment', 'StatefulSet'].includes(o.kind) && o.metadata.name === name)
    .map(o => o.spec.template.metadata.labels)[0];
  const selects = (selector, labels) => Object.entries(selector.matchLabels).every(([k, v]) => labels?.[k] === v);
  const workerLabels = deployment.spec.template.metadata.labels;
  const policy = find(enabled.objects, 'NetworkPolicy', native).spec;
  assert.ok(selects(policy.podSelector, workerLabels));
  const metricsPeers = find(enabled.objects, 'NetworkPolicy', 'falcone-bbx-apisix-metrics').spec.ingress[0].from;
  assert.deepEqual(policy.ingress, [{from: metricsPeers, ports: [{protocol: 'TCP', port: 9465}]}]);
  const peers = policy.egress.flatMap(rule => rule.to.filter(to => to.podSelector && !to.namespaceSelector)
    .map(to => ({ selector: to.podSelector, port: rule.ports[0].port })));
  for (const [name, port] of [['falcone-bbx-alpha-workflow-engine', 8443], ['falcone-bbx-control-plane', 8080],
    ['falcone-bbx-postgresql', 5432], ['falcone-bbx-kafka', 9092], ['falcone-bbx-seaweedfs-s3', 8333]]) {
    assert.ok(labelsOf(name), `${name} pods exist`);
    assert.ok(peers.some(p => p.port === port && selects(p.selector, labelsOf(name))), `egress to ${name}:${port}`);
  }
  for (const name of ['falcone-bbx-alpha-workflow-engine', 'falcone-bbx-kafka-internal-only', 'falcone-bbx-seaweedfs-internal-only']) {
    const admitted = find(enabled.objects, 'NetworkPolicy', name).spec.ingress.flatMap(rule => rule.from ?? []);
    assert.ok(admitted.some(from => from.podSelector && !from.namespaceSelector && selects(from.podSelector, workerLabels)), `${name} admits the worker`);
  }
  const [v4, v6] = policy.egress.at(-1).to.map(to => to.ipBlock);
  for (const range of ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '100.64.0.0/10']) assert.ok(v4.except.includes(range), range);
  assert.ok(v6.except.includes('fc00::/7'));
});

test('init containers give the engine the public key and leave out the engine worker\'s workspace', async () => {
  const files = { '/native-settings/identity.json': JSON.stringify({ issuer: 'i', audience: 'a', invokeAudience: 'x', caller: 'c', keyId: 'k', actorSubject: 's' }),
    '/config/engine.json': JSON.stringify({ workerScope: {} }), '/public/native-worker/public-key': 'PUBLIC' };
  const written = {};
  const io = { read: async p => files[p], write: async (p, v) => { written[p] = JSON.parse(v); } };
  await trustWorker(io);
  // The engine accepts exactly these five fields.
  assert.deepEqual(written['/config/engine.json'].hostedWorkerIdentity, { issuer: 'i', audience: 'a', caller: 'c', keyId: 'k', verificationKey: 'PUBLIC' });
  let waits = 0;
  await workerSettings({ ...io, wait: async () => { waits += 1; files['/ids/ids.json'] = JSON.stringify({ tenantId: 't', flowsWorkspaceId: 'ws' }); } });
  assert.equal(waits, 1);
  assert.deepEqual(written['/config/native.json'], { EXCLUDE_FUNCTIONS_WORKSPACES: 'ws' });
  assert.deepEqual(written['/config/scope.json'], { tenantId: 't', workspaceId: 'ws' });
});

test('liveness restarts the worker only once the engine serves the new certificate or accepts the new key', async () => {
  const env = { NODE_EXTRA_CA_CERTS: '/ca', NATIVE_WORKER_SIGNING_KEY_FILE: '/key', WORKER_HEALTH_PORT: '8080' };
  const files = { '/ca': 'old-ca', '/key': 'old-key' };
  let served = false, accepted = false, live = true;
  const options = { env, read: async p => files[p], write: async (p, v) => { files[p] = v; },
    fetchImpl: async () => ({ ok: live }), serves: async () => served, accepts: async () => accepted };
  assert.equal(await probe('startup', options), true);
  assert.equal(await probe('live', options), true);
  files['/ca'] = 'new-ca';
  assert.equal(await probe('live', options), true, 'the engine still serves the old certificate');
  served = true;
  assert.equal(await probe('live', options), false);
  assert.equal(await probe('startup', options), true);
  assert.equal(await probe('live', options), true);
  files['/key'] = 'new-key';
  assert.equal(await probe('live', options), true);
  accepted = true;
  assert.equal(await probe('live', options), false);
  live = false;
  assert.equal(await probe('startup', options), false);
});

test('the key check sends a signed empty begin', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const env = { NATIVE_WORKER_ENGINE_URL: 'https://engine.svc:8443', NATIVE_WORKER_ISSUER: 'i', NATIVE_WORKER_AUDIENCE: 'a', NATIVE_WORKER_CALLER: 'c',
    NATIVE_WORKER_KEY_ID: 'k', NATIVE_WORKER_ACTOR_SUBJECT: 's' };
  const accepted = await engineAccepts(privateKey.export({ type: 'pkcs8', format: 'pem' }), env, {
    read: async () => JSON.stringify({ tenantId: 't', workspaceId: 'w' }),
    fetchImpl: async (url, request) => {
      assert.equal(url, 'https://engine.svc:8443/worker/begin');
      assert.equal(request.body, '{}');
      const [header, payload, signature] = request.headers.authorization.slice(7).split('.');
      assert.ok(verify(null, Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')));
      return { status: 400 };
    },
  });
  assert.equal(accepted, true);
});

const upgradeArgs = ['--is-upgrade', '--set', 'deployment.upgrade.currentVersion=0.3.1',
  '--set', 'global.webhookDatabase.migration.backupVerified=true',
  '--set', 'global.webhookDatabase.migration.parityVerified=true',
  '--set-string', 'global.webhookDatabase.migration.backupReference=bbx-native-worker-backup'];

// Helm --wait runs post-install/post-upgrade hooks only after every Deployment is ready, so nothing
// the worker needs for readiness may come from a hook.
test('lifecycle order: credentials and role are provisioned before workload readiness', () => {
  const helmUpgrade = render(umbrellaChart, ['-f', resolve(umbrellaChart, 'values/staging.yaml'), ...on, ...upgradeArgs]);
  const isHook = o => Boolean(o.metadata.annotations?.['helm.sh/hook']);
  const provision = helmUpgrade.objects.filter(o => o.kind === 'Job' && o.metadata.name.startsWith('openbao-native-worker-provision-'));
  assert.equal(provision.length, 1);
  const role = roleJobOf(helmUpgrade.objects);
  for (const job of [provision[0], role]) assert.ok(!isHook(job), `${job.metadata.name} is not a hook`);
  // It is the existing create-only seed, records and ESO read policy included, under the same identity.
  const seed = find(helmUpgrade.objects, 'Job', 'openbao-function-invocation-seed');
  assert.ok(isHook(seed));
  assert.deepEqual(provision[0].spec, seed.spec);
  const script = provision[0].spec.template.spec.containers.find(c => c.name === 'function-invocation-seed').args[0];
  assert.match(script, /bao policy write alpha-workflow/);
  assert.match(script, /path "secret\/data\/alpha\/workflow\/native-worker"/);
  assert.match(script, / native-worker native-worker-db; do/);
  for (const suffix of ['', '-public', '-db']) {
    assert.ok(!isHook(find(helmUpgrade.objects, 'ExternalSecret', `native-workflow-worker${suffix}`)));
  }
  // Argo CD: no extra Job; seed, then Secrets, then role, then the worker.
  assert.ok(!enabled.objects.some(o => o.metadata.name.startsWith('openbao-native-worker-provision-')));
  const wave = o => Number(o.metadata.annotations['argocd.argoproj.io/sync-wave']);
  const order = [find(enabled.objects, 'Job', 'openbao-function-invocation-seed'),
    find(enabled.objects, 'ExternalSecret', 'native-workflow-worker-db'), roleJobOf(enabled.objects), deployment].map(wave);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.equal(new Set(order).size, order.length);
  // Without alphaFunctions the control plane has no wave (0) and syncs before the worker's Secrets
  // exist, so it must not require one.
  const early = render(umbrellaChart, [...valuesFiles, ...on, '--set', 'global.alphaFunctions.enabled=false', '--set', 'global.functionBuilds.enabled=false', '--set-json', 'global.functionsPools=[]']);
  const api = find(early.objects, 'Deployment', 'falcone-bbx-control-plane');
  assert.equal(api.metadata.annotations?.['argocd.argoproj.io/sync-wave'], undefined);
  assert.equal(api.spec.template.spec.volumes.find(v => v.name === 'flow-functions-key').secret.optional, true);
  // A fresh install has no initialized OpenBao, and off renders no provisioning Job.
  for (const args of [on, upgradeArgs]) {
    const result = render(umbrellaChart, ['-f', resolve(umbrellaChart, 'values/staging.yaml'), ...args]);
    assert.doesNotMatch(result.text, /openbao-native-worker-provision/);
  }
});

// Needs psql and a server named by PG* variables; creates and drops its own databases and roles.
const postgres = spawnSync('psql', ['-tAc', 'SELECT 1'], { encoding: 'utf8' }).status === 0;
test('the role reads the worker tables, connects to workspace databases and can do nothing else', { skip: !postgres && 'psql or a PostgreSQL server is unavailable' }, () => {
  const suffix = `${process.pid}`;
  const database = `nw_${suffix}`, workspaceDatabase = `wsdb_nw_${suffix}`, password = 'test-only';
  const psql = (args, extra = {}) => spawnSync('psql', args, { encoding: 'utf8', env: { ...process.env, ...extra } });
  const sql = (statement, db = database, extra = {}) => psql(['-d', db, '-v', 'ON_ERROR_STOP=1', '-tAc', statement], extra);
  const ok = result => { assert.equal(result.status, 0, result.stderr); return result.stdout.trim(); };
  const hadRole = ok(sql("SELECT count(*) FROM pg_roles WHERE rolname='falcone_native_worker'", 'postgres')) !== '0';
  const dataRoles = ['falcone_service', 'falcone_anon'];
  const createdDataRoles = dataRoles.filter(role => ok(sql(`SELECT count(*) FROM pg_roles WHERE rolname='${role}'`, 'postgres')) === '0');
  const tables = ['flow_native_runs', 'flow_execution_credentials', 'workspace_llm_providers', 'workspace_llm_connections', 'workspace_llm_connection_models',
    'workspace_llm_ledger_settings', 'workspace_llm_budgets', 'workspace_llm_price_lists', 'workspace_llm_prices', 'unrelated'];
  try {
    ok(sql(`CREATE DATABASE ${database}`, 'postgres'));
    for (const table of tables) ok(sql(`CREATE TABLE ${table} (id text)`));
    ok(sql('CREATE TABLE workspace_llm_usage (id text, usage_id bigserial)'));
    ok(sql('CREATE TABLE workspace_databases (database_name text)'));
    ok(sql(`CREATE DATABASE ${workspaceDatabase}`, 'postgres'));
    ok(sql(`REVOKE CONNECT ON DATABASE ${workspaceDatabase} FROM PUBLIC`, 'postgres'));
    ok(psql(['-q', '-v', 'ON_ERROR_STOP=1', '-v', 'executor_role=' + ok(sql('SELECT current_user')),
      '-f', resolve(umbrellaChart, 'files/workspace-data-roles.sql')], { PGDATABASE: database }));
    const apply = () => ok(psql(['-q', '-v', 'ON_ERROR_STOP=1', '-f', resolve(umbrellaChart, 'files/native-workflow-worker/role.sql')],
      { PGDATABASE: database, NATIVE_WORKER_DB_PASSWORD: password }));
    apply();
    apply();
    const asWorker = { PGUSER: 'falcone_native_worker', PGPASSWORD: password };
    assert.notEqual(sql('SELECT 1', workspaceDatabase, asWorker).status, 0, 'not registered yet');
    ok(sql(`INSERT INTO workspace_databases VALUES ('${workspaceDatabase}')`));
    ok(sql('SELECT 1', workspaceDatabase, asWorker));
    ok(sql('SELECT * FROM flow_native_runs', database, asWorker));
    ok(sql("INSERT INTO workspace_llm_usage (id) VALUES ('u')", database, asWorker));
    ok(sql('SELECT * FROM workspace_llm_ledger_settings FOR UPDATE', database, asWorker));
    for (const statement of ['SELECT * FROM unrelated', 'DELETE FROM flow_native_runs', "INSERT INTO flow_execution_credentials VALUES ('x')"]) {
      assert.match(sql(statement, database, asWorker).stderr, /permission denied/, statement);
    }
  } finally {
    sql(`DROP DATABASE IF EXISTS ${workspaceDatabase} WITH (FORCE)`, 'postgres');
    sql(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`, 'postgres');
    if (!hadRole) sql('DROP ROLE IF EXISTS falcone_native_worker', 'postgres');
    for (const role of createdDataRoles) sql(`DROP ROLE IF EXISTS ${role}`, 'postgres');
  }
});

const stagingOnlyFiles = ['-f', resolve(umbrellaChart, 'values/staging.yaml')];
const mailOff = ['--set', 'global.nativeWorkflowWorker.email.enabled=false'];
const mailVariables = {
  FLOW_SMTP_HOST: 'smtp.resend.com', FLOW_SMTP_PORT: '465', FLOW_SMTP_SECURITY: 'tls',
  FLOW_SMTP_USERNAME: 'resend', FLOW_SMTP_FROM: 'falcone@gntik.ai', FLOW_SMTP_PASSWORD_FILE: '/email/password',
};
const mailSecret = 'in-falcone-native-workflow-worker-email';
const mailPath = 'secret/data/alpha/workflow/email"';
const podSpecOf = o => o.kind === 'CronJob' ? o.spec.jobTemplate.spec.template.spec : o.spec?.template?.spec;

test('staging gives the worker the mail settings and the password as a read-only file', () => {
  const variables = Object.fromEntries(worker.env.filter(e => e.name.startsWith('FLOW_SMTP_')).map(e => {
    assert.equal(e.valueFrom, undefined, e.name);
    return [e.name, e.value];
  }));
  assert.deepEqual(variables, mailVariables);
  const mount = worker.volumeMounts.find(m => env.FLOW_SMTP_PASSWORD_FILE.value === `${m.mountPath}/password`);
  assert.equal(mount.readOnly, true);
  const volume = pod.volumes.find(v => v.name === mount.name);
  // Required, not optional: the password is stored before delivery.
  assert.deepEqual(volume.secret, { secretName: mailSecret, defaultMode: 0o440, items: [{ key: 'password', path: 'password' }] });
  const external = externalSecrets.get(mailSecret);
  assert.equal(external.metadata.name, 'native-workflow-worker-email');
  assert.deepEqual(external.spec.data, [{ secretKey: 'password', remoteRef: { key: 'alpha/workflow/email', property: 'password' } }]);
  const form = name => {
    const { data, target, ...rest } = find(enabled.objects, 'ExternalSecret', name).spec;
    return { ...rest, creationPolicy: target.creationPolicy, deletionPolicy: target.deletionPolicy };
  };
  assert.deepEqual(form('native-workflow-worker-email'), form('native-workflow-worker-db'));
});

test('email adds one ExternalSecret and one read path, and only the native worker uses the Secret', () => {
  const without = render(umbrellaChart, [...valuesFiles, ...mailOff]);
  assert.doesNotMatch(without.text, /FLOW_SMTP_|workflow-worker-email|alpha\/workflow\/email|checksum\/mail-settings/);
  const before = new Map(without.objects.map(o => [key(o), o]));
  assert.deepEqual(enabled.objects.filter(o => !before.has(key(o))).map(key), ['ExternalSecret/native-workflow-worker-email']);
  assert.equal(enabled.objects.length, without.objects.length + 1);
  assert.deepEqual(enabled.objects.filter(o => before.has(key(o)) && JSON.stringify(o) !== JSON.stringify(before.get(key(o)))).map(key).sort(), [
    'ConfigMap/openbao-policy-function-invocation',
    `Deployment/${native}`,
    'Job/openbao-function-invocation-seed',
  ]);
  const policyOf = objects => find(objects, 'ConfigMap', 'openbao-policy-function-invocation').data['alpha-workflow.hcl'];
  const pathsOf = objects => policyOf(objects).match(/^path "[^"]+"/gm);
  assert.deepEqual(pathsOf(enabled.objects).filter(p => !pathsOf(without.objects).includes(p)), [`path "${mailPath}`]);
  assert.equal(pathsOf(enabled.objects).length, pathsOf(without.objects).length + 1);
  assert.ok(policyOf(enabled.objects).includes(`path "${mailPath} {\n  capabilities = ["read"]\n}`));
  const users = enabled.objects.filter(o => JSON.stringify(podSpecOf(o) ?? {}).includes(mailSecret)).map(key);
  assert.deepEqual(users, [`Deployment/${native}`]);
});

test('the bootstrap never writes the mail record, and no render holds a password', () => {
  const scripts = find(enabled.objects, 'Job', 'openbao-function-invocation-seed').spec.template.spec.containers
    .map(c => c.args[0]).join('\n');
  // Its only mention is the read path of the policy.
  assert.equal(scripts.split('alpha/workflow/email').length - 1, 1);
  assert.ok(scripts.includes(`path "secret/data/alpha/workflow/email"`));
  for (const list of scripts.match(/for record in [^\n]*; do/g)) assert.doesNotMatch(list, /\bemail\b/);
  for (const object of enabled.objects.filter(o => o.kind === 'Secret')) {
    assert.notEqual(object.metadata.name, mailSecret);
  }
  assert.doesNotMatch(enabled.text, /FLOW_SMTP_PASSWORD(?!_FILE)/);
});

test('default values and standalone staging with observability email disabled render no mail object', () => {
  const defaults = run('helm', ['template', 'falcone-bbx', umbrellaChart]);
  assertSuccess(defaults, 'default render');
  for (const text of [defaults.stdout, render(umbrellaChart, [...stagingOnlyFiles, '--set', 'global.observabilityAlertEmail.enabled=false']).text]) {
    assert.doesNotMatch(text, /FLOW_SMTP_|workflow-worker-email|alpha\/workflow\/email|checksum\/mail-settings/);
  }
});

test('a changed mail setting changes the worker pod template annotation', () => {
  const annotationOf = objects => find(objects, 'Deployment', native).spec.template.metadata.annotations['checksum/mail-settings'];
  const original = annotationOf(enabled.objects);
  assert.match(original, /^[0-9a-f]{64}$/);
  for (const change of ['host=smtp.example.test', 'port=587', 'security=starttls', 'username=other', 'from=other@example.test']) {
    const changed = render(umbrellaChart, [...valuesFiles, '--set', `global.nativeWorkflowWorker.email.${change}`]);
    assert.notEqual(annotationOf(changed.objects), original, change);
  }
});

test('the schema refuses incomplete mail settings, other security and any password', () => {
  const email = 'global.nativeWorkflowWorker.email';
  for (const [args, message] of [
    [['--set', `${email}.enabled=true`, '--set', `${email}.from=a@example.test`], /email\/host/],
    [['--set', `${email}.enabled=true`, '--set', `${email}.host=smtp.example.test`], /email\/from/],
    [[...valuesFiles, '--set', `${email}.host=`], /email\/host/],
    [[...valuesFiles, '--set', `${email}.from=`], /email\/from/],
    [[...valuesFiles, '--set', `${email}.security=none`], /email\/security/],
    [[...valuesFiles, '--set', `${email}.password=x`], /password/],
    [[...valuesFiles, '--set', `${email}.passwordFile=/x`], /passwordFile/],
    [['--set', `${email}.password=x`], /password/],
  ]) {
    const result = run('helm', ['template', 'falcone-bbx', umbrellaChart, ...args]);
    assertFailure(result, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
  }
});
