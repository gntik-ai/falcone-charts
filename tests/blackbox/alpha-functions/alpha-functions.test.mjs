import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, createHash, sign } from 'node:crypto';
import { readFileSync, mkdtempSync, symlinkSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { configuration, artifactDigest } from '../../../charts/in-falcone/files/alpha-functions/configure.mjs';
import { acquire, refresh } from '../../../charts/in-falcone/files/alpha-functions/token.mjs';
import { target, verifyArtifact } from '../../../charts/in-falcone/files/alpha-functions/relay.mjs';
import { render, run, assertSuccess, repoRoot, umbrellaChart, workloadPodSpecs } from '../fixtures/blackbox.mjs';

const args = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(n => ['-f', resolve(umbrellaChart, `values/${n}.yaml`)]);
const staging = render(umbrellaChart, args);
const objects = staging.objects;
const named = (kind, name) => objects.find(o => o.kind === kind && o.metadata.name === name);
const pool = named('Deployment', 'falcone-bbx-alpha-functions');
const pod = pool.spec.template.spec;
const cp = objects.find(o => o.kind === 'Deployment' && o.spec.template.spec.containers.some(c => c.name === 'control-plane'));
const control = cp.spec.template.spec.containers.find(c => c.name === 'control-plane');
const env = Object.fromEntries(control.env.filter(e => 'value' in e).map(e => [e.name, e.value]));
const settingsMap = named('ConfigMap', 'in-falcone-alpha-functions-settings');
const settings = JSON.parse(settingsMap.data['settings.json']);
const wave = object => Number(object.metadata.annotations?.['argocd.argoproj.io/sync-wave'] ?? 0);
const publicPem = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' });
const ids = { tenantId: 'runtime-tenant', workspaceId: 'runtime-workspace', functions: [{ functionId: 'runtime-native-function-sentinel', artifactDigest }] };

const executorPod = rendered => rendered.find(o => o.kind === 'Deployment'
  && o.spec.template.spec.containers.some(c => c.name === 'control-plane-executor')).spec.template.spec;
const executorEnv = rendered => executorPod(rendered).containers.find(c => c.name === 'control-plane-executor').env ?? [];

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

test('native pool pins worker 0.2.5, Python and the public component, with no registry credential', () => {
  const worker = pod.containers[0];
  assert.equal(worker.image, 'docker.io/gntik/falcone-serverless-worker@sha256:99a59d3db5505082e470ea1d967bccf64598a98b8d34609758517a05b95cdffd');
  assert.equal(pod.imagePullSecrets, undefined);
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.securityContext.seccompProfile.type, 'RuntimeDefault');
  assert.equal(worker.securityContext.readOnlyRootFilesystem, true);
  assert.equal(worker.securityContext.allowPrivilegeEscalation, false);
  assert.deepEqual(worker.securityContext.capabilities.drop, ['ALL']);
  assert.equal(worker.resources.requests.memory, '1Gi');
  assert.deepEqual(worker.startupProbe.httpGet, { path: '/startupz', port: 'probes' });
  assert.equal(worker.startupProbe.periodSeconds, 2);
  assert.equal(worker.startupProbe.periodSeconds * worker.startupProbe.failureThreshold, 600);
  assert.equal(worker.readinessProbe.timeoutSeconds, 5);
  assert.deepEqual(pod.initContainers.map(c => c.name), ['tls-relay', 'configure', 'fetch-token', 'component-fetcher', 'component-sync']);
  assert.equal(pod.initContainers[0].restartPolicy, 'Always');
  assert.deepEqual(JSON.parse(settingsMap.data['component.json']), {
    image: 'ghcr.io/gntik-ai/in-falcone-fn-runtime@sha256:2c15daac5cd38ebbaa9cacacfd1f86754bf2decf4a7a673d459902adcbc0356c', artifactDigest,
  });
  assert.equal(settingsMap.data.ALPHA_PROOF_COMPONENT_OCI_DIGEST, 'sha256:2c15daac5cd38ebbaa9cacacfd1f86754bf2decf4a7a673d459902adcbc0356c');
  assert.equal(settingsMap.data.artifactDigest, artifactDigest);
  const upstream = readFileSync(resolve(umbrellaChart, 'files/alpha-functions/fetch.py'), 'utf8');
  assert.equal(settingsMap.data['fetch.py'].trim(), upstream.trim());
});

test('control plane admits only non-production and rereads the optional IDs directory', () => {
  assert.equal(env.FUNCTIONS_NATIVE_ALPHA, 'true');
  assert.equal(env.FUNCTIONS_INSTALLATION_SCOPE, 'non-production');
  assert.equal(env.ALPHA_PROOF_SCOPE, 'falcone-staging');
  assert.equal(env.FUNCTIONS_NATIVE_ALPHA_ALLOWLIST, undefined);
  const mount = control.volumeMounts.find(m => env.FUNCTIONS_NATIVE_ALPHA_IDS_FILE.startsWith(m.mountPath + '/'));
  assert.equal(mount.subPath, undefined);
  assert.deepEqual(cp.spec.template.spec.volumes.find(v => v.name === mount.name).configMap,
    { name: 'in-falcone-alpha-proof-ids', optional: true });
  assert.equal(env.NATIVE_WORKER_URL, 'http://falcone-bbx-alpha-functions.falcone-bbx.svc:8080/v1/execute');
  assert.equal(env.NATIVE_EXECUTION_KEY_ID, 'falcone-staging-alpha-execution-1');
  assert.equal(env.NATIVE_EXECUTION_POOL_PROFILE, 'falcone-staging-python-alpha');
  assert.equal(env.NATIVE_EXECUTION_MAX_LIFETIME_SECONDS, '600');
  assert.equal(env.NATIVE_EXECUTION_KEY_PATH, '/var/run/falcone/alpha-execution/private-key');
  const executionMount = control.volumeMounts.find(m => env.NATIVE_EXECUTION_KEY_PATH.startsWith(m.mountPath + '/'));
  assert.equal(executionMount.readOnly, true);
  assert.deepEqual(cp.spec.template.spec.volumes.find(v => v.name === executionMount.name).secret, {
    secretName: 'in-falcone-alpha-functions-execution-key', defaultMode: 288, items: [{ key: 'private-key', path: 'private-key' }],
  });
  assert.notEqual(env.NATIVE_EXECUTION_KEY_PATH, env.FUNCTIONS_NATIVE_SIGNING_KEY_PATH);
  assert.equal(env.NATIVE_DISPATCHER_TOKEN_URL, 'https://iam.baas.musematic.ai/realms/in-falcone-platform/protocol/openid-connect/token');
  assert.equal(settings.issuer, env.NATIVE_DISPATCHER_TOKEN_URL.replace('/protocol/openid-connect/token', ''));
});

test('production and either flag off remove all native alpha bindings', () => {
  for (const extra of [
    ['--skip-schema-validation', '--set', 'global.environment=production'], ['--set', 'global.environment=prod'],
    ['--set', 'global.alphaFunctions.enabled=false'], ['--set', 'global.alphaBootstrap.enabled=false'],
  ]) {
    // Staging lists a Functions pool, which is refused with alpha off or in production; these cases have none.
    const result = render(umbrellaChart, [...args, ...extra, '--set-json', 'global.functionsPools=[]',
      '--set', 'global.nativeWorkflowWorker.enabled=false', '--set', 'global.functionBuilds.enabled=false', '--set', 'temporal.enabled=true']);
    assert.equal(executorEnv(result.objects).some(e => ['FUNCTIONS_INSTALLATION_SCOPE', 'ALPHA_PROOF_SCOPE'].includes(e.name)), false);
    assert.doesNotMatch(result.text, /FUNCTIONS_NATIVE_ALPHA|FUNCTIONS_NATIVE_SIGNING|NATIVE_DISPATCHER_|NATIVE_EXECUTION_|NATIVE_WORKER_URL|alpha-functions|alpha\/functions/);
  }
  const defaults = render(umbrellaChart);
  assert.equal(executorEnv(defaults.objects).some(e => ['FUNCTIONS_INSTALLATION_SCOPE', 'ALPHA_PROOF_SCOPE'].includes(e.name)), false);
  assert.doesNotMatch(defaults.text, /FUNCTIONS_NATIVE_ALPHA|alpha-functions/);
});

test('runtime config binds tenant, workspace, audiences, issuer and independent public signer', () => {
  const config = configuration(ids, settings, publicPem);
  assert.deepEqual(config.components, [{ action_id: ids.functions[0].functionId, digest: artifactDigest }]);
  assert.equal(config.root.public_key.length, 32);
  assert.equal(config.root.builder, env.FUNCTIONS_NATIVE_SIGNING_BUILDER);
  assert.equal(settings.signingKeyId, env.FUNCTIONS_NATIVE_SIGNING_KEY_ID);
  assert.match(config.worker, /version = 2/);
  assert.match(config.worker, /interactive_profiles = \["python@0\.25\.1"\]/);
  assert.match(config.worker, /pool_id = "falcone-staging-python-alpha"/);
  assert.match(config.worker, /tenant = "runtime-tenant"/);
  assert.match(config.worker, /workspace = "runtime-workspace"/);
  assert.match(config.worker, /allow_list = \[\]/);
  assert.ok(config.worker.includes(`issuer = ${JSON.stringify(settings.issuer)}`));
  for (const [setting, role] of Object.entries({ NATIVE_WORKER_AUDIENCE: 'worker', NATIVE_ADMISSION_AUDIENCE: 'admission',
    NATIVE_OCI_SHIM_AUDIENCE: 'oci-shim', NATIVE_IMAGE_INTAKE_AUDIENCE: 'image-intake', NATIVE_IMAGE_ASSEMBLER_AUDIENCE: 'image-assembler' })) {
    assert.equal(settings.audiences[role], env[setting]);
    assert.ok(config.worker.includes(`${JSON.stringify(role)} = ${JSON.stringify(env[setting])}`));
  }
  assert.equal(new Set(Object.values(settings.audiences)).size, 7);
  for (const invalid of [{}, { ...ids, functions: [] }, { ...ids, functions: [{ functionId: 'runtime-native-function-sentinel', artifactDigest: 'sha256:wrong' }] }])
    assert.throws(() => configuration(invalid, settings, publicPem), /proof component binding refused/);
  const toml = run('python3', ['-c', 'import sys,tomllib; c=tomllib.loads(sys.stdin.read()); assert c["service_identity"]["workspace"]=="runtime-workspace"'], { input: config.worker });
  assertSuccess(toml, 'worker TOML');
});

test('credentials and private keys have only their intended containers; rendering contains no values or function ids', () => {
  const consumers = secret => workloadPodSpecs(objects).flatMap(({object, podSpec}) => {
    const volumes = (podSpec.volumes ?? []).filter(v => v.secret?.secretName === secret).map(v => v.name);
    return [...(podSpec.initContainers ?? []), ...podSpec.containers].filter(c => (c.volumeMounts ?? []).some(m => volumes.includes(m.name)))
      .map(c => `${object.metadata.name}/${c.name}`);
  });
  assert.deepEqual(consumers('in-falcone-function-invocation'), [`${cp.metadata.name}/control-plane`]);
  assert.deepEqual(consumers('in-falcone-alpha-functions-component-signer'), [`${cp.metadata.name}/control-plane`]);
  assert.deepEqual(consumers('in-falcone-alpha-functions-fetch'), [`${pool.metadata.name}/fetch-token`, `in-falcone-alpha-proof-seed/seed`]);
  assert.deepEqual(consumers('in-falcone-alpha-functions-dispatcher').sort(), [`${cp.metadata.name}/control-plane`].sort());
  assert.deepEqual(consumers('in-falcone-alpha-functions-execution-key'), [`${cp.metadata.name}/control-plane`]);
  const executionSecret = named('ExternalSecret', 'alpha-functions-execution-key');
  assert.deepEqual(executionSecret.spec.data.map(d => d.remoteRef), ['private-key', 'public-key'].map(property => ({key: 'alpha/functions/execution-key', property})));
  const policy = objects.find(o => o.kind === 'ConfigMap' && Object.values(o.data ?? {}).some(v => v.includes('secret/data/alpha/functions/execution-key')));
  assert.ok(policy);
  const publicSecret = named('ExternalSecret', 'alpha-functions-component-signer-public');
  assert.deepEqual(publicSecret.spec.data.map(d => d.remoteRef.property), ['public-key']);
  assert.equal(publicSecret.spec.data[0].remoteRef.key, 'alpha/functions/component-signer');
  const credential = pod.volumes.find(v => v.name === 'fetch-credential');
  assert.equal(credential.emptyDir.medium, 'Memory');
  assert.equal(pod.containers[0].volumeMounts.some(m => /fetch|secret|signer/.test(m.name)), false);
  const fetcher = pod.initContainers.find(c => c.name === 'component-fetcher');
  assert.equal(fetcher.volumeMounts.find(m => m.name === 'fetch-credential').readOnly, true);
  assert.equal(fetcher.env.find(e => e.name === 'FALCONE_FETCH_CA').value, '1');
  assert.doesNotMatch(staging.text, /^\s*-----BEGIN PRIVATE KEY-----\s*\n\s*[A-Za-z0-9+/=]+\s*\n|runtime-native-function-sentinel|runtime-tenant|runtime-workspace/m);
  for (const record of ['fetch', 'dispatcher', 'component-signer', 'execution-key']) {
    const es = named('ExternalSecret', `alpha-functions-${record}`);
    assert.equal(es.spec.target.creationPolicy, 'Orphan');
    assert.equal(es.spec.target.deletionPolicy, 'Retain');
  }
});

test('all mounted managed resources precede consumers and the pool follows seed wave 5', () => {
  assert.ok(wave(cp) < 5);
  assert.ok(wave(pool) > 5);
  const bootstrap = objects.find(o => o.kind === 'Job' && o.spec.template.spec.containers.some(c => c.name === 'bootstrap'));
  assert.equal(wave(bootstrap), 4);
  assert.equal(bootstrap.metadata.annotations['argocd.argoproj.io/hook'], 'Sync');
  assert.equal(bootstrap.metadata.annotations['helm.sh/hook-delete-policy'], 'before-hook-creation');
  const publisher = named('Job', 'in-falcone-alpha-functions-ca-publisher');
  assert.ok(wave(publisher) < wave(pool));
  for (const {object, podSpec} of workloadPodSpecs(objects)) {
    for (const volume of podSpec.volumes ?? []) {
      const name = volume.secret?.secretName ?? volume.configMap?.name;
      if (!name) continue;
      const resource = objects.find(o => ((o.kind === 'Secret' || o.kind === 'ConfigMap') && o.metadata.name === name)
        || (o.kind === 'ExternalSecret' && o.spec.target?.name === name)
        || (o.kind === 'Certificate' && o.spec.secretName === name));
      if (resource && [cp, pool, publisher, bootstrap].includes(object))
        assert.ok(wave(resource) < wave(object), `${object.metadata.name} mounts ${name} too early`);
    }
  }
  assert.equal(pod.volumes.find(v => v.name === 'identity-ca').configMap.name, 'in-falcone-alpha-functions-identity-ca');
  assert.ok(settingsMap.data['publish-ca.mjs'].includes("binaryData: { 'ca.der':"));
});

test('fetch token uses the seeded client and keeps the secret out of argv, env, logs and other mounts', async () => {
  const secret = Buffer.from(randomBytes(32).toString('hex'));
  const expected = Buffer.from(secret);
  const token = randomBytes(32).toString('base64url');
  let wrote = false;
  await acquire({ read: async path => path === '/settings/settings.json' ? JSON.stringify(settings)
    : path === '/ids/ids.json' ? JSON.stringify(ids) : secret,
  request: async (url, options) => {
    assert.equal(url, 'http://falcone-keycloak:8080/realms/in-falcone-platform/protocol/openid-connect/token');
    assert.equal(options.redirect, 'error');
    assert.equal(options.body.get('client_id'), 'sa-alpha-proof-fetcher-runtime-workspace');
    assert.equal(options.body.get('grant_type'), 'client_credentials');
    assert.ok(Buffer.from(options.body.get('client_secret')).equals(expected));
    return { ok: true, json: async () => ({ token_type: 'Bearer', access_token: token }) };
  }, write: async (path, value, options) => {
    assert.equal(path, '/credential/token'); assert.equal(value === token, true);
    assert.equal(options.mode, 0o600); wrote = true;
  } });
  assert.equal(wrote, true);
  assert.ok(secret.every(b => b === 0));
  assert.equal(staging.text.includes(expected.toString()), false);
  assert.equal(staging.text.includes(token), false);
  const invalid = Buffer.from(expected.toString() + '\n');
  await assert.rejects(acquire({ read: async path => path === '/settings/settings.json' ? JSON.stringify(settings)
    : path === '/ids/ids.json' ? JSON.stringify(ids) : invalid,
  request: () => { throw new Error('must not request'); }, write: () => { throw new Error('must not write'); } }), /fetch credential refused/);
  assert.ok(invalid.every(b => b === 0));
  expected.fill(0);
});

test('relay permits only GET of JWKS and scoped components, with pinned loopback TLS and restricted network', () => {
  assert.equal(target('GET', '/v1/platform/functions/components', settings), settings.controlPlane);
  assert.equal(target('POST', '/v1/platform/functions/components', settings), null);
  assert.equal(target('GET', '/v1/platform/functions/components?workspace=other', settings), null);
  assert.equal(target('GET', '/realms/in-falcone-platform/protocol/openid-connect/certs', settings), settings.keycloak);
  for (const suffix of ['', '.signature.json']) assert.equal(target('GET', `/v1/platform/functions/runtime-native-function-sentinel/components/${artifactDigest}${suffix}`, settings), settings.controlPlane);
  for (const path of ['/admin', '/realms/in-falcone-platform/protocol/openid-connect/token', '/v1/platform/functions/runtime-native-function-sentinel/components/../admin', `/v1/platform/functions/runtime-native-function-sentinel/components/${artifactDigest}?x=1`])
    assert.equal(target('GET', path, settings), null);
  assert.equal(target('POST', '/realms/in-falcone-platform/protocol/openid-connect/certs', settings), null);
  assert.equal(pod.hostAliases[0].ip, '127.0.0.1');
  assert.equal(new URL(settings.jwksEndpoint).hostname, pod.hostAliases[0].hostnames[0]);
  const policy = named('NetworkPolicy', 'falcone-bbx-alpha-functions').spec;
  assert.deepEqual(policy.policyTypes, ['Ingress', 'Egress']);
  assert.equal(policy.ingress.length, 2);
  assert.deepEqual(policy.ingress[1], {from: [{podSelector: {matchLabels: {"falcone.dev/alpha-proof": "python-functions"}}}], ports: [{protocol: "TCP", port: 8081}]});
  assert.deepEqual(policy.ingress[0].ports, [{ protocol: 'TCP', port: 8080 }]);
  assert.deepEqual(policy.ingress[0].from[0].podSelector.matchLabels, cp.spec.selector.matchLabels);
  assert.equal(policy.ingress[0].from[0].namespaceSelector.matchLabels['kubernetes.io/metadata.name'], 'falcone-bbx');
  assert.equal(policy.egress.length, 2);
  assert.equal(policy.egress[1].to.length, 2);
  assert.deepEqual(policy.egress[1].ports, [{ protocol: 'TCP', port: 8080 }]);
});

test('dispatcher realm contract has one worker audience and 300 second service-account tokens', () => {
  const payload = JSON.parse(objects.find(o => o.kind === 'ConfigMap' && o.data?.['native-dispatcher.json']).data['native-dispatcher.json']);
  assert.equal(payload.clientId, env.NATIVE_DISPATCHER_CLIENT_ID);
  assert.equal(payload.clientAuthenticatorType, 'client-secret');
  assert.equal(payload.publicClient, false);
  assert.equal(payload.fullScopeAllowed, false);
  assert.equal(payload.serviceAccountsEnabled, true);
  assert.equal(payload.standardFlowEnabled, false);
  assert.equal(payload.directAccessGrantsEnabled, false);
  assert.equal(payload.attributes['access.token.lifespan'], '300');
  assert.equal(payload.protocolMappers.length, 1);
  assert.equal(payload.protocolMappers[0].config['included.custom.audience'], env.NATIVE_WORKER_AUDIENCE);
});

test('duplicate audiences and non-HTTPS dispatcher endpoints are refused', () => {
  for (const extra of [['--set', 'global.alphaFunctions.audiences.compiler=urn:falcone-staging:native:worker'],
    ['--set', 'global.keycloakIssuerBaseUrl=http://iam.invalid']]) {
    const result = run('helm', ['template', 'falcone-bbx', umbrellaChart, ...args, ...extra]);
    assert.notEqual(result.status, 0);
  }
});

// Exercise staging's added create-only records without creating key/credential files.
for (const mode of ['missing', 'existing', 'race', 'denied', 'incomplete']) {
  test(`native credential records preserve custody: ${mode}`, () => {
    const source = readFileSync(resolve(umbrellaChart, 'charts/openbao/templates/_alpha-bootstrap.tpl'), 'utf8')
      .replace(/{{ if eq \(include "in-falcone.alphaFunctions.enabled" .\) "true" }}/g, '').replaceAll('{{ include "in-falcone.functionsPools.records" . }}', '')
      .replace(/{{ if eq \(include "in-falcone.nativeWorkflowWorker.enabled" .\) "true" }}.*?{{ end }}/g, '')
      .replaceAll('{{ include "in-falcone.nativeWorkflowWorker.records" . }}', '').replaceAll('{{ end }}', '');
    const seed = source.split('# Alpha bootstrap:')[1].split('{{- end }}')[0];
    // Use a unique directory for empty marker files only; no credential bytes touch disk.
    const script = `
set -euo pipefail
D=$(mktemp -d .native-custody-XXXXXX)
trap 'rm -rf "$D"' EXIT
declare -A stored=() writes=()
bao() {
  local path="" arg
  for arg in "$@"; do case "$arg" in secret/alpha/*) path="$arg" ;; esac; done
  [ -n "$path" ] || return 1
  if [ "$MODE" = denied ] && [[ "$path" = secret/alpha/functions/* ]]; then return 1; fi
  if [ "$2" = get ]; then
    if [ "$MODE" = incomplete ] && [ "$path" = secret/alpha/functions/component-signer ] && [[ "$*" = *-field=* ]]; then return 1; fi
    [ -n "\${stored[$path]:-}" ] || [ "$MODE" = existing ] || [ "$MODE" = incomplete ]
    return
  fi
  [ "$2 $3" = 'put -cas=0' ] || return 1
  [ -z "\${stored[$path]:-}" ] || return 1
  if [ "$path" = secret/alpha/functions/component-signer ] || [ "$path" = secret/alpha/functions/execution-key ]; then
    [[ "$*" = *'private-key=@'*'public-key=@'* ]] || return 1
  fi
  stored[$path]=retained
  writes[$path]=$((\${writes[$path]:-0}+1))
  [ "$MODE" != race ] || return 1
}
touch() {
  command touch "$1"
  case "$1" in *.generate) command touch "\${1%.generate}.ready" ;; esac
}
`;
    const body = ('alpha_dir=' + seed.split('alpha_dir=')[1]).replace('/function-invocation/alpha', '"$D"');
    const check = `
for record in fetch component-signer execution-key dispatcher; do
  path=secret/alpha/functions/$record
  if [ "$MODE" = existing ]; then [ "\${writes[$path]:-0}" = 0 ]; else [ "\${writes[$path]}" = 1 ]; fi
done
`;
    const result = run('bash', ['-ec', script + body + body + check], { env: { ...process.env, MODE: mode } });
    if (['denied', 'incomplete'].includes(mode)) assert.notEqual(result.status, 0);
    else assertSuccess(result, 'two native credential bootstrap runs');
    assert.doesNotMatch(result.stdout + result.stderr, /BEGIN .*KEY|private-key=/);
    if (!['denied', 'incomplete'].includes(mode))
      for (const record of ['fetch', 'component-signer', 'dispatcher'])
        assert.ok(result.stdout.includes(`secret/alpha/functions/${record}`));
  });
}

for (const mode of ['create', 'update', 'mapper-missing', 'denied', 'duplicate']) {
  test(`native Keycloak reconciliation: ${mode}`, () => {
    const source = readFileSync(resolve(umbrellaChart, 'templates/bootstrap-script-configmap.yaml'), 'utf8');
    const fn = 'ensure_native_dispatcher() {' + source.split('    ensure_native_dispatcher() {')[1].split('{{- end }}')[0];
    const payload = JSON.parse(objects.find(o => o.kind === 'ConfigMap' && o.data?.['native-dispatcher.json']).data['native-dispatcher.json']);
    const script = `
set -euo pipefail
KEYCLOAK_BASE_URL=http://keycloak.invalid
KEYCLOAK_REALM_ID=in-falcone-platform
PAYLOAD_DIR=/unused
require_env() { [ -n "\${!1:-}" ]; }
jq() {
  case "$*" in
    '. + {secret:env.ALPHA_NATIVE_DISPATCHER_SECRET} '*) printf '%s' "$PAYLOAD" | command jq --arg secret "$CANARY" '. + {secret:$secret}' ;;
    '-c .protocolMappers[0] '*) printf '%s' "$PAYLOAD" | command jq -c '.protocolMappers[0]' ;;
    *) command jq "$@" ;;
  esac
}
curl() {
  local args="$*" body
  if [ "$MODE" = denied ]; then return 1; fi
  if [[ "$args" = *'?clientId='* ]]; then
    if [ "$MODE" = duplicate ]; then printf '[{},{}]';
    elif [ "$MODE" = create ]; then printf '[]';
    else printf '[{"id":"uuid","clientId":"falcone-native-dispatcher"}]'; fi
  elif [[ "$args" != *--data-binary* ]]; then
    if [ "$MODE" = mapper-missing ]; then printf '[]';
    else printf '[{"id":"mapper","name":"native-worker-audience"}]'; fi
  else
    body=$(cat)
    if [[ "$args" = *protocol-mappers* ]]; then
      printf '%s' "$body" | command jq -e --arg audience "$AUDIENCE" '.config["included.custom.audience"] == $audience' >/dev/null
      if [ "$MODE" = mapper-missing ]; then [[ "$args" = *'-X POST'* ]] || return 1; printf 201;
      else [[ "$args" = *'-X PUT'*'/mapper'* ]] || return 1; printf 204; fi
    else
      printf '%s' "$body" | command jq -e --arg secret "$CANARY" '.fullScopeAllowed == false and .secret == $secret and .attributes["access.token.lifespan"] == "300" and .serviceAccountsEnabled and (.directAccessGrantsEnabled | not)' >/dev/null || return 1
      if [ "$MODE" = create ]; then [[ "$args" = *'-X POST'* ]] || return 1; printf 201;
      else [[ "$args" = *'-X PUT'* ]] || return 1; printf 204; fi
    fi
  fi
}
`;
    const canary = randomBytes(32).toString('hex');
    const result = run('bash', ['-ec', script + fn + '\nensure_native_dispatcher token'], {
      env: { ...process.env, MODE: mode, PAYLOAD: JSON.stringify(payload), CANARY: canary, ALPHA_NATIVE_DISPATCHER_SECRET: canary, AUDIENCE: settings.audiences.worker },
    });
    if (['denied', 'duplicate'].includes(mode)) assert.notEqual(result.status, 0);
    else assertSuccess(result, 'native dispatcher reconciliation');
    assert.equal((result.stdout + result.stderr).includes(canary), false);
    assert.equal(result.stdout, '');
  });
}


test('projected scripts execute through ConfigMap-style symlinks and fail closed without mounted settings', () => {
  const directory = mkdtempSync(resolve(repoRoot, '.native-entrypoint-'));
  try {
    for (const [file, message] of [['configure.mjs', 'alpha worker configuration refused'],
      ['token.mjs', 'alpha fetch token acquisition refused'], ['relay.mjs', 'alpha TLS relay refused']]) {
      const entry = resolve(directory, file);
      symlinkSync(resolve(umbrellaChart, 'files/alpha-functions', file), entry);
      // Restrict reads to this checkout: no ambient cluster settings or credentials
      // can be consumed, even if the test runs on a configured operator machine.
      const result = run('node', ['--permission', `--allow-fs-read=${repoRoot}`, entry]);
      assert.notEqual(result.status, 0, `${file} must execute its entry point`);
      assert.equal(result.stderr.trim(), message);
      assert.equal(result.stdout, '');
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('fetch init retries refused and corrupt components until all digests verify', () => {
  assertSuccess(run('python3', ['-B', 'tests/blackbox/alpha-functions/fetch_test.py']), 'component fetch retries');
  const fetcher = pod.initContainers.find(c => c.name === 'component-fetcher');
  assert.equal(fetcher.restartPolicy, undefined);
  assert.equal(pod.initContainers.find(c => c.name === 'fetch-token').restartPolicy, 'Always');
});

test('fetch credential refresh survives issuer failures and bounds renewal intervals', async () => {
  let attempts = 0;
  const delays = [];
  const stop = new Error('test complete');
  await assert.rejects(refresh({ once: async () => {
    if (++attempts === 1) throw new Error('issuer unavailable');
    return 60000;
  }, wait: async delay => { delays.push(delay); if (delays.length === 2) throw stop; } }), error => error === stop);
  assert.deepEqual(delays, [5000, 60000]);
});

test('artifact verification accepts the pinned Rust signing_message wire format', () => {
  // Independent literal encoding of Provenance and DOMAIN from artifact_signature.rs
  // at d7ced5210902eea6ceb76faa2b6eebbceda5c248, L7, L11-L17, L36-L40:
  // https://github.com/gntik-ai/falcone-serverless/blob/d7ced5210902eea6ceb76faa2b6eebbceda5c248/worker/src/artifact_signature.rs#L7-L40
  // Do not build these bytes with JSON.stringify: this guards field order,
  // compact serialization, the NUL domain separator, and Vec<u8> evidence.
  const message = Buffer.from('falcone.function-artifact.v1\0{"version":1,"revision":"wire-contract","artifact_digest":"sha256:4318813560126f8538e43205074c67aa0f52328ce37c59a1048c05c023bdd467","source_digest":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","builder":"fixture-builder"}');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const digest = 'sha256:4318813560126f8538e43205074c67aa0f52328ce37c59a1048c05c023bdd467';
  // Evidence object order deliberately differs from the signed Rust struct order.
  const evidence = { key_id: 'fixture-key', signature: [...sign(null, message, privateKey)],
    provenance: { builder: 'fixture-builder', source_digest: `sha256:${'a'.repeat(64)}`,
      artifact_digest: digest, revision: 'wire-contract', version: 1 } };
  assert.equal(verifyArtifact(Buffer.from('public artifact fixture'), evidence, digest,
    { signingKeyId: 'fixture-key', signingBuilder: 'fixture-builder' },
    publicKey.export({ format: 'pem', type: 'spki' })), true);
});

test('readiness requires component signature and builder verification through the loopback relay', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pem = publicKey.export({ format: 'pem', type: 'spki' });
  const raw = Buffer.from('public artifact fixture');
  const digest = `sha256:${createHash('sha256').update(raw).digest('hex')}`;
  const provenance = { version: 1, revision: 'seed-revision', artifact_digest: digest,
    source_digest: `sha256:${'a'.repeat(64)}`, builder: settings.signingBuilder };
  const evidence = { key_id: settings.signingKeyId, provenance,
    signature: [...sign(null, Buffer.concat([Buffer.from('falcone.function-artifact.v1\0'), Buffer.from(JSON.stringify(provenance))]), privateKey)] };
  assert.equal(verifyArtifact(raw, evidence, digest, settings, pem), true);
  for (const invalid of [
    { ...evidence, signature: Array(64).fill(0) },
    { ...evidence, key_id: 'untrusted' },
    { ...evidence, provenance: { ...provenance, builder: 'other' } },
    { ...evidence, provenance: { ...provenance, extra: true } },
    { ...evidence, provenance: { ...provenance, source_digest: 'invalid' } },
    { ...evidence, signature: [256, ...evidence.signature.slice(1)] },
  ]) assert.equal(verifyArtifact(raw, invalid, digest, settings, pem), false);
  assert.equal(verifyArtifact(Buffer.from('tampered'), evidence, digest, settings, pem), false);
  const relay = pod.initContainers.find(c => c.name === 'tls-relay');
  for (const name of ['artifacts', 'component-public']) assert.equal(relay.volumeMounts.find(m => m.name === name).readOnly, true);
  assert.equal(target('GET', `/internal/verify/${digest}`, settings), null, 'verification is never forwarded upstream');
});


test('fetch failures report only fixed reasons without credentials or endpoint details', () => {
  const script = String.raw`
import contextlib
import hashlib
import http.client
import importlib.util
import io
from pathlib import Path
import ssl
import tempfile
from unittest.mock import patch

source = Path('charts/in-falcone/files/alpha-functions/fetch.py')
spec = importlib.util.spec_from_file_location('fetch', source)
fetch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fetch)
endpoint = 'https://private-endpoint.invalid'
token = 'memory-only-sensitive-token'
component = b'public component'
entry = {'action_id': 'example', 'digest': 'sha256:' + hashlib.sha256(component).hexdigest()}

class Stop(Exception):
    pass

for reason in ['http_404', 'http_401', 'connection_error', 'tls_error', 'digest_mismatch', 'signature_refused', 'token_unavailable', 'other']:
    class Response(io.BytesIO):
        status = int(reason[5:]) if reason.startswith('http_') else 200
        def getheader(self, name):
            return str(len(self.getvalue())) if name == 'Content-Length' else None

    class Connection:
        def __init__(self, *args, **kwargs):
            pass
        def request(self, *args, **kwargs):
            if reason == 'connection_error':
                raise ConnectionRefusedError(endpoint + token)
            if reason == 'tls_error':
                raise ssl.SSLError(endpoint + token)
            if reason == 'other':
                raise ValueError(endpoint + token)
        def getresponse(self):
            return Response(b'corrupt' if reason == 'digest_mismatch' else component)
        def close(self):
            pass

    def read_token():
        if reason == 'token_unavailable':
            raise FileNotFoundError(endpoint + token)
        return token

    def stop(delay):
        assert delay == 30
        raise Stop()

    output = io.StringIO()
    with tempfile.TemporaryDirectory(dir='.') as directory, contextlib.redirect_stdout(output), patch.object(fetch.http.client, 'HTTPSConnection', Connection):
        try:
            fetch.fetch_all(endpoint, [entry], Path(directory), wait=stop, read_token=read_token)
        except Stop:
            pass
        else:
            raise AssertionError('failure must retry')
    assert output.getvalue() == f'component 1/1 fetch attempt 1 failed: {reason}; pool remains unready; retrying in 30 seconds\n', output.getvalue()
    assert endpoint not in output.getvalue()
    assert token not in output.getvalue()
`;
  assertSuccess(run('python3', ['-B', '-c', script]), 'redacted fetch failure reasons');
});


test('native sync sidecar shares fetch identity, relay, image and security with bounded artifact storage', () => {
  const init = pod.initContainers.find(c => c.name === 'component-fetcher');
  const sync = pod.initContainers.find(c => c.name === 'component-sync');
  assert.equal(sync.restartPolicy, 'Always');
  assert.equal(sync.image, init.image);
  assert.deepEqual(sync.command, [...init.command, '--sync']);
  for (const field of ['env', 'securityContext', 'volumeMounts']) assert.deepEqual(sync[field], init[field]);
  assert.equal(sync.resources.requests['ephemeral-storage'], '768Mi');
  assert.equal(sync.resources.limits['ephemeral-storage'], '768Mi');
  assert.equal(pod.volumes.find(v => v.name === 'artifacts').emptyDir.sizeLimit, '768Mi');
  assert.equal(pod.containers.length, 1);
  assertSuccess(run('python3', ['-B', 'tests/blackbox/alpha-functions/sync_test.py']), 'component sync local server contracts');
});
