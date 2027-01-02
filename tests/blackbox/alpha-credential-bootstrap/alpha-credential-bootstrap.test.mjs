import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import test from 'node:test';
import { render, run, repoRoot, umbrellaChart, assertSuccess } from '../fixtures/blackbox.mjs';

// These custody tests exercise the workflow-only path. Native records are covered
// separately by alpha-functions tests with the native records enabled.
const source = readFileSync(resolve(umbrellaChart, 'charts/openbao/templates/_alpha-bootstrap.tpl'), 'utf8')
  .replace(/{{ if eq \(include "in-falcone.(?:alphaFunctions|nativeWorkflowWorker).enabled" .\) "true" }}.*?{{ end }}/g, '')
  .replaceAll('{{ include "in-falcone.nativeWorkflowWorker.records" . }}', '')
  .replace(' || [ "$record" = functions-component-signer ]', '');
const seed = source.split('# Alpha bootstrap:')[1].split('{{- end }}')[0];
const records = ['worker', 'facade', 'invoke-route', 'pg-migration', 'pg-runtime', 'dispatcher', 'flow-trigger-key'];

for (const mode of ['missing', 'existing', 'race', 'denied', 'incomplete', 'stale', 'failed']) {
  test(`alpha bootstrap preserves custody: ${mode}`, () => {
    const directory = mkdtempSync(resolve(repoRoot, '.alpha-bootstrap-test-'));
    try {
      // Stub KV state lives only in this shell's memory. The generator handshake
      // is simulated, so this test never creates credential or key files.
      const stub = `
set -euo pipefail
umask 077
declare -A stored=() writes=()
for record in worker facade invoke-route pg-migration pg-runtime dispatcher flow-trigger-key; do
  if [ "$MODE" = existing ] || [ "$MODE" = incomplete ]; then stored[$record]="$CANARY"; fi
done
bao() {
  local record="" arg
  for arg in "$@"; do case "$arg" in secret/alpha/workflow/*) record="\${arg##*/}";; esac; done
  [ -n "$record" ] || return 1
  [ "$MODE" != denied ] || return 1
  if [ "$2" = get ]; then
    [ -n "\${stored[$record]:-}" ] || return 1
    if [ "$MODE" = incomplete ] && [[ "$*" = *-field=* ]]; then return 1; fi
    return 0
  fi
  [ "$2" = put ] && [ "$3" = -cas=0 ] || return 1
  [ -z "\${stored[$record]:-}" ] || { echo overwrite >&2; return 1; }
  if [ "$record" = worker ] || [ "$record" = facade ]; then
    [[ "$*" = *'private-key=@'*'public-key=@'* ]] || return 1
  else [[ "$*" = *'value=@'* ]] || return 1; fi
  writes[$record]=$((\${writes[$record]:-0}+1))
  stored[$record]="$CANARY"
  [ "$MODE" != race ] || return 1
}
if [ "$MODE" = stale ]; then
  for record in worker facade invoke-route pg-migration pg-runtime dispatcher flow-trigger-key; do
    command touch "$ALPHA_TEST_DIR/$record.generate" "$ALPHA_TEST_DIR/$record.ready" "$ALPHA_TEST_DIR/$record.stored"
  done
fi
if [ "$MODE" = failed ]; then command touch "$ALPHA_TEST_DIR/failed"; fi
touch() {
  case "$1" in *.generate)
    [ ! -f "\${1%.generate}.ready" ] && [ ! -f "\${1%.generate}.stored" ] || return 1 ;;
  esac
  command touch "$1"
  case "$1" in *.generate) command touch "\${1%.generate}.ready" ;; esac
}
`;
      const body = 'alpha_dir=' + seed.split('alpha_dir=')[1];
      const rewritten = body.replace('/function-invocation/alpha', directory);
      const check = `
for record in worker facade invoke-route pg-migration pg-runtime dispatcher flow-trigger-key; do
  [ "\${stored[$record]}" = "$CANARY" ]
  if [ "$MODE" = existing ]; then [ "\${writes[$record]:-0}" = 0 ];
  else [ "\${writes[$record]}" = 1 ]; fi
done
`;
      const canary = randomBytes(32).toString('hex');
      const result = run('bash', ['-ec', stub + rewritten + rewritten + check], {
        env: { ...process.env, MODE: mode, CANARY: canary, ALPHA_TEST_DIR: directory },
      });
      if (mode === 'denied' || mode === 'incomplete' || mode === 'failed') assert.notEqual(result.status, 0);
      else assertSuccess(result, 'two create-only alpha bootstrap runs');
      assert.equal((result.stdout + result.stderr).includes(canary), false);
      assert.doesNotMatch(result.stdout + result.stderr, /BEGIN .*KEY|overwrite/);
      const lines = (result.stdout + result.stderr).trim().split('\n');
      assert.ok(lines.every(line => /^secret\/alpha\/workflow\/(worker|facade|invoke-route|pg-migration|pg-runtime|dispatcher|flow-trigger-key)( (incomplete|provisioning failed|generation failed))?$/.test(line)));
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
}

// Exercise the real two-container protocol without writing credentials or keys
// to files: OpenSSL emits recognizable non-secret stand-ins in this test only.
for (const mode of ['missing', 'existing', 'failure']) {
  test(`alpha generator and seed handshake: ${mode}`, () => {
    const directory = mkdtempSync(resolve(repoRoot, '.alpha-generator-test-'));
    try {
      const generator = ('set +x' + source.split('      set +x')[1].split('  volumeMounts:')[0])
        .replace('/function-invocation/alpha', directory).replaceAll('sleep 1', 'sleep 0.01');
      const body = ('alpha_dir=' + seed.split('alpha_dir=')[1])
        .replace('/function-invocation/alpha', directory).replaceAll('sleep 1', 'sleep 0.01');
      const stub = `
set -euo pipefail
declare -A stored=() writes=()
if [ "$MODE" = existing ]; then
  for record in worker facade invoke-route pg-migration pg-runtime dispatcher flow-trigger-key; do stored[$record]=retained; done
fi
openssl() {
  case "$1" in
    genpkey)
      [ "$2 $3 $4" = '-algorithm ED25519 -out' ] || return 1
      printf '%s' test-private-placeholder > "$5" ;;
    pkey)
      [ "$MODE" != failure ] || return 1
      [ "$2 $4 $5" = '-in -pubout -out' ] || return 1
      [ "$(cat "$3")" = test-private-placeholder ] || return 1
      printf '%s' test-public-placeholder > "$6" ;;
    rand)
      [ "$2 $3" = '-hex 32' ] || return 1
      # Match OpenSSL's trailing newline; this is deliberately not random.
      printf '%064d\\n' 0 ;;
    *) return 1 ;;
  esac
}
bao() {
  local record="" arg value file
  for arg in "$@"; do case "$arg" in secret/alpha/workflow/*) record="\${arg##*/}";; esac; done
  [ -n "$record" ] || return 1
  if [ "$2" = get ]; then [ -n "\${stored[$record]:-}" ]; return; fi
  [ "$2 $3" = 'put -cas=0' ] || return 1
  [ -z "\${stored[$record]:-}" ] || return 1
  for arg in "\${@:5}"; do
    file="\${arg#*=@}"
    # Byte count catches a trailing newline that command substitution trims.
    if [ "$record" != worker ] && [ "$record" != facade ]; then
      [ "$(wc -c < "$file")" -eq 64 ] || return 1
      value=$(cat "$file")
      [[ "$value" =~ ^[0-9a-f]{64}$ ]] || return 1
    else
      case "$arg" in
        private-key=@*) [ "$(cat "$file")" = test-private-placeholder ] || return 1 ;;
        public-key=@*) [ "$(cat "$file")" = test-public-placeholder ] || return 1 ;;
        *) return 1 ;;
      esac
    fi
  done
  stored[$record]=retained
  writes[$record]=$((\${writes[$record]:-0}+1))
}
run_generator() {
` + generator + `
}
trap 'if [ -n "\${generator_pid:-}" ]; then kill "$generator_pid" 2>/dev/null || :; wait "$generator_pid" 2>/dev/null || :; fi' EXIT
`;
      const iteration = `
rm -f "${directory}"/*
run_generator &
generator_pid=$!
` + body + `
wait "$generator_pid"
unset generator_pid
for record in worker facade invoke-route pg-migration pg-runtime dispatcher flow-trigger-key; do
  [ "\${stored[$record]}" = retained ]
  if [ "$MODE" = existing ]; then
    [ "\${writes[$record]:-0}" = 0 ]
    [ -f "${directory}/$record.skip" ]
  else
    [ "\${writes[$record]}" = 1 ]
    if [ "$round" = 1 ]; then [ -f "${directory}/$record.stored" ];
    else [ -f "${directory}/$record.skip" ]; fi
  fi
done
[ ! -f "${directory}/failed" ]
`;
      const result = run('bash', ['-ec', stub + '\nround=1\n' + iteration + '\nround=2\n' + iteration], {
        env: { ...process.env, MODE: mode }, timeout: 10_000,
      });
      if (mode === 'failure') {
        assert.notEqual(result.status, 0);
        assert.ok(readFileSync(resolve(directory, 'failed')).length === 0);
      } else assertSuccess(result, 'two real generator/seed handshakes');
      assert.doesNotMatch(result.stdout + result.stderr, /placeholder|0{64}|BEGIN .*KEY/);
      assert.ok((result.stdout + result.stderr).trim().split('\n').every(line =>
        /^secret\/alpha\/workflow\/(worker|facade|invoke-route|pg-migration|pg-runtime|dispatcher|flow-trigger-key)( generation failed)?$/.test(line)));
      for (const record of records) {
        for (const property of ['value', 'private-key', 'public-key']) {
          assert.equal(run('test', ['!', '-e', resolve(directory, `${record}.${property}`)]).status, 0,
            'generator removes material after storage or failure');
        }
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
}

test('actual scalar generator emits 64 hex bytes without a newline', () => {
  const body = source.split('          value=$(openssl rand')[1].split('        fi')[0];
  const script = ('value=$(openssl rand' + body).replace(' > "$D/$record.value"', '');
  const result = run('sh', ['-ec', script]);
  assert.equal(result.status, 0);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout.length, 64);
  assert.equal(/^[0-9a-f]{64}$/.test(result.stdout), true);
  assert.equal(result.stdout.includes('\n'), false);
});

test('worker OpenSSL commands produce a valid Ed25519 PEM pair through pipes', () => {
  // Use the generator's commands, replacing file IO with stdin/stdout. Key
  // material remains in process memory, including assertion failure messages.
  const commands = source.split('if [ "$record" = worker ] || [ "$record" = facade ]; then')[1].split('        else')[0];
  const privateCommand = commands.trim().split('\n')[0].trim().replace(' -out "$D/$record.private-key"', '');
  const publicCommand = commands.trim().split('\n')[1].trim()
    .replace(' -in "$D/$record.private-key"', '').replace(' -out "$D/$record.public-key"', '');
  const generated = run('sh', ['-ec', privateCommand]);
  assert.equal(generated.status, 0);
  assert.match(generated.stdout, /^-{5}BEGIN PRIVATE KEY-{5}\n/);
  const derived = run('sh', ['-ec', publicCommand], { input: generated.stdout });
  assert.equal(derived.status, 0);
  assert.match(derived.stdout, /^-{5}BEGIN PUBLIC KEY-{5}\n/);
  const privateKey = createPrivateKey(generated.stdout);
  const publicKey = createPublicKey(derived.stdout);
  assert.equal(privateKey.asymmetricKeyType, 'ed25519');
  assert.equal(publicKey.asymmetricKeyType, 'ed25519');
  const message = Buffer.from('alpha bootstrap test');
  assert.equal(verify(null, message, publicKey, sign(null, message, privateKey)), true);
});

const hasHelm = run('helm', ['version', '--short']).status === 0;
const hasYaml = run('python3', ['-c', 'import yaml']).status === 0;
test('alpha staging render, production exclusion, secret references and script syntax', { skip: (!hasHelm || !hasYaml) && 'Helm and PyYAML are required for rendering' }, () => {
  const stagingArgs = ['-f', resolve(umbrellaChart, 'values/staging.yaml'), '-f', resolve(umbrellaChart, 'values/staging-cluster.yaml'), '-f', resolve(umbrellaChart, 'values/staging-argocd.yaml')];
  const staging = render(umbrellaChart, stagingArgs);
  for (const record of records) {
    const prefix = record === 'flow-trigger-key' ? '' : 'alpha-workflow-';
    const external = staging.objects.filter(o => o.kind === 'ExternalSecret' && o.metadata.name === `${prefix}${record}`);
    assert.equal(external.length, 1);
    assert.equal(external[0].spec.target.name, `in-falcone-${prefix}${record}`);
    assert.deepEqual(external[0].spec.data.map(d => d.remoteRef.property), ['worker', 'facade'].includes(record) ? ['private-key', 'public-key'] : ['value']);
  }
  const seedJob = staging.objects.find(o => o.kind === 'Job' && o.metadata.name === 'openbao-function-invocation-seed');
  assert.ok(seedJob);
  for (const c of seedJob.spec.template.spec.containers) assertSuccess(run('sh', ['-n', '-c', c.args[0]]), c.name);
  const bootstrap = staging.objects.find(o => o.kind === 'Job' && o.spec.template.spec.containers.some(c => c.name === 'bootstrap'));
  assert.ok(bootstrap.spec.template.spec.containers[0].env.find(e => e.name === 'ALPHA_DISPATCHER_SECRET').valueFrom.secretKeyRef);
  assert.equal(staging.objects.filter(o => o.kind === 'ExternalSecret' && o.metadata.name === 'platform-function-invocation').length, 1);
  assert.equal(staging.objects.filter(o => o.kind === 'ExternalSecret' && o.metadata.name === 'iam-superadmin').length, 1);
  const payload = staging.objects.find(o => o.kind === 'ConfigMap' && o.data?.['alpha-dispatcher.json']).data;
  assert.equal(JSON.parse(payload['alpha-dispatcher.json']).serviceAccountsEnabled, true);
  assert.equal(JSON.parse(payload['alpha-facade.json']).bearerOnly, true);
  assert.equal(Object.hasOwn(JSON.parse(payload['alpha-dispatcher.json']), 'secret'), false);
  assert.doesNotMatch(staging.text, /-----BEGIN (PRIVATE|PUBLIC) KEY-----\n[A-Za-z0-9+/]{20}/);
  for (const args of [[], ['--set', 'global.alphaBootstrap=null', '--set', 'global.functionBuilds.enabled=false'], [...stagingArgs, '--set', 'global.alphaBootstrap=null', '--set', 'global.functionBuilds.enabled=false', '--set-json', 'global.functionsPools=[]'], [...stagingArgs, '--set', 'global.alphaBootstrap.enabled=false', '--set', 'global.functionBuilds.enabled=false', '--set-json', 'global.functionsPools=[]'], [...stagingArgs, '--set', 'global.environment=prod', '--set', 'global.functionBuilds.enabled=false', '--set-json', 'global.functionsPools=[]'], ['-f', resolve(umbrellaChart, 'values/prod.yaml')]]) {
    // Disable independent mail routing when checking alpha resource exclusion.
    const rendered = render(umbrellaChart, [...args, '--set', 'global.nativeWorkflowWorker.enabled=false', '--set', 'global.observabilityAlertEmail.enabled=false', '--set', 'temporal.enabled=true']);
    assert.doesNotMatch(rendered.text, /alpha-workflow-|alpha-key-generator|alpha-dispatcher.json|falcone-workflow-facade|secret\/alpha\/workflow/);
  }
  const customRefresh = render(umbrellaChart, [...stagingArgs, '--set', 'eso.eso.refreshInterval=7m']);
  for (const record of records) {
    assert.equal(customRefresh.objects.find(o => o.kind === 'ExternalSecret' && o.metadata.name === (record === 'flow-trigger-key' ? record : `alpha-workflow-${record}`)).spec.refreshInterval, '7m');
  }
  const install = render(umbrellaChart, ['--set', 'global.alphaBootstrap.enabled=true']);
  assert.ok(install.objects.find(o => o.kind === 'Job' && o.metadata.name === 'openbao-init').spec.template.spec.containers.some(c => c.name === 'alpha-key-generator'));
});

test('alpha generator shell syntax', () => {
  const body = source.split('      set +x')[1].split('  volumeMounts:')[0];
  assertSuccess(run('sh', ['-n', '-c', 'set +x' + body]), 'alpha generator syntax');
});

for (const mode of ['create', 'update', 'denied', 'duplicate']) {
  test(`alpha Keycloak reconciliation: ${mode}`, () => {
    const script = readFileSync(resolve(umbrellaChart, 'templates/bootstrap-script-configmap.yaml'), 'utf8');
    const fn = 'ensure_alpha_identities() {' + script.split('    ensure_alpha_identities() {')[1].split('{{- end }}')[0];
    const stub = `
set -euo pipefail
PAYLOAD_DIR=/unused
KEYCLOAK_BASE_URL=https://keycloak.invalid
KEYCLOAK_REALM_ID=in-falcone-platform
require_env() { [ -n "\${!1:-}" ]; }
cat() {
  case "$1" in
    */alpha-facade.json) printf '%s' '{"clientId":"falcone-workflow-facade","bearerOnly":true}' ;;
    */alpha-dispatcher.json) printf '%s' '{"clientId":"falcone-workflow-dispatcher","serviceAccountsEnabled":true}' ;;
    *) return 1 ;;
  esac
}
curl() {
  local args="$*" body client
  if [[ "$args" = *clientId=falcone-workflow-facade* ]]; then client=falcone-workflow-facade;
  else client=falcone-workflow-dispatcher; fi
  if [[ "$args" != *--data-binary* ]]; then
    case "$MODE" in
      denied) return 1 ;;
      duplicate) printf '%s' '[{},{}]' ;;
      update) printf '[{"id":"uuid","clientId":"%s"}]' "$client" ;;
      *) printf '[]' ;;
    esac
  else
    body="$(command cat)"
    if [[ "$body" = *falcone-workflow-dispatcher* ]]; then
      printf '%s' "$body" | jq -e --arg secret "$ALPHA_DISPATCHER_SECRET" '.secret == $secret' >/dev/null
    else
      printf '%s' "$body" | jq -e '.bearerOnly and (has("secret") | not)' >/dev/null
    fi
    if [ "$MODE" = update ]; then [[ "$args" = *'-X PUT'*'/clients/uuid' ]] || return 1; printf 204;
    else [[ "$args" = *'-X POST'*'/clients' ]] || return 1; printf 201; fi
  fi
}
`;
    const canary = randomBytes(32).toString('hex');
    const result = run('bash', ['-ec', stub + fn + '\nensure_alpha_identities token'], {
      env: { ...process.env, MODE: mode, ALPHA_DISPATCHER_SECRET: canary },
    });
    if (mode === 'denied' || mode === 'duplicate') {
      assert.notEqual(result.status, 0);
      assert.equal(result.stderr.trim(), '[bootstrap] alpha identity reconciliation failed');
    }
    else assertSuccess(result, 'alpha identity reconciliation');
    assert.equal((result.stdout + result.stderr).includes(canary), false);
    assert.equal(result.stdout, '');
  });
}
