import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configuration, artifactDigest } from '../../../charts/in-falcone/files/alpha-functions/configure.mjs';
import { render, umbrellaChart } from '../fixtures/blackbox.mjs';

import { poolConfiguration } from '../../../charts/in-falcone/files/alpha-functions-pools/configure.mjs';

test('Beta named-workspace worker admits the exact builder language profiles, including JavaScript and TypeScript', () => {
  const publicPem = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' });
  const { worker } = poolConfiguration({
    tenantId: '52fdaf26-dc50-4b63-9baa-caf3fe8bb91f',
    workspaceId: '8f3a58db-6891-408e-b93e-83040d03a888',
    functions: [],
    pool: { name: 'beta', profile: 'falcone-staging-python-pool-beta' },
  }, {
    namespace: 'falcone-staging',
    controlPlane: 'https://control-plane.invalid',
    issuer: 'https://identity.invalid/realms/in-falcone-platform',
    jwksEndpoint: 'https://identity.invalid/certs',
    audiences: { worker: 'urn:falcone-staging:native:worker' },
    signingBuilder: 'test-builder',
  }, publicPem);

  const profileLines = worker.split('\n').filter(line => /^interactive_profiles\s*=/.test(line));
  assert.equal(profileLines.length, 1, 'worker must declare exactly one interactive_profiles allowlist');
  const profiles = JSON.parse(profileLines[0].slice(profileLines[0].indexOf('=') + 1));
  assert.deepEqual(profiles, [
    'python@0.25.1',
    'javascript@1.41.0', // JavaScript and TypeScript builds share this profile.
    'go@0.44.0',
    'java@0.14.1',
    'dotnet@0.8.0-preview00011',
  ], 'Beta functionsPools worker must admit every supported builder profile so JavaScript calls are not refused');
});

// Fixed inputs make the alpha worker snapshot independent of keys and cluster state.
const ids = { tenantId: 'tenant', workspaceId: 'workspace', functions: [],
  pool: { name: 'beta', profile: 'falcone-staging-python-pool-beta' } };
const settings = { namespace: 'falcone-staging', controlPlane: 'https://control-plane.invalid',
  issuer: 'https://identity.invalid', jwksEndpoint: 'https://identity.invalid/certs',
  audiences: { worker: 'urn:worker' }, signingBuilder: 'test-builder' };
const publicPem = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' });

// Keep temporary chart and script copies in the checkout, including for offline runs.
const temporary = () => mkdtempSync(resolve('.pool-language-profiles-'));

test('alpha worker remains byte-identical and the pool changes only its id, profiles, concurrency and secret keys', () => {
  const alpha = configuration({ ...ids, functions: [{ functionId: 'none', artifactDigest }] }, settings, publicPem);
  // Baseline worker text from the unchanged alpha script at 8d79d108.
  assert.equal(createHash('sha256').update(alpha.worker).digest('hex'), '2eb07bbbae4bf091b958ac5c827469b50386ac2eae3892767014094ec93287a7');
  const pool = poolConfiguration(ids, settings, publicPem);
  assert.doesNotMatch(alpha.worker, /compile_threads/);
  assert.doesNotMatch(pool.worker, /compile_threads/);
  assert.match(pool.worker, /^secrets_endpoint = .*\nready_after_prepare_ms = 480000$/m);
  assert.equal(pool.worker.replace(/^pool_id = .*$/m, 'pool_id = "falcone-staging-python-alpha"')
    .replace(/^secrets_endpoint = .*\nready_after_prepare_ms = .*\n/m, '')
    .replace(/^concurrency = 4$/m, 'concurrency = 1')
    .replace(/^interactive_profiles = .*$/m, 'interactive_profiles = ["python@0.25.1"]'), alpha.worker);
  assert.deepEqual(pool.root, alpha.root);
});

test('pool configuration refuses an alpha script without the expected profiles line', async () => {
  const directory = temporary();
  try {
    for (const name of ['alpha-functions', 'alpha-functions-pools']) {
      mkdirSync(join(directory, name));
      const source = readFileSync(resolve(umbrellaChart, `files/${name}/configure.mjs`), 'utf8');
      const changed = name === 'alpha-functions'
        ? source.replace('interactive_profiles = ["python@0.25.1"]', 'interactive_profiles = []') : source;
      if (name === 'alpha-functions') assert.notEqual(changed, source);
      writeFileSync(join(directory, name, 'configure.mjs'), changed);
    }
    const { poolConfiguration: changed } = await import(pathToFileURL(join(directory, 'alpha-functions-pools/configure.mjs')));
    assert.throws(() => changed(ids, settings, publicPem), { message: 'interactive profiles not found' });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('changing the pool script changes only the pool Deployment settings checksum', () => {
  const directory = temporary();
  try {
    const chart = join(directory, 'chart');
    cpSync(umbrellaChart, chart, { recursive: true });
    const args = ['staging', 'staging-cluster', 'staging-argocd']
      .flatMap(name => ['-f', resolve(chart, `values/${name}.yaml`)]);
    const before = render(chart, args);
    const script = join(chart, 'files/alpha-functions-pools/configure.mjs');
    const source = readFileSync(script, 'utf8');
    const changed = source.replace('javascript@1.41.0', 'javascript@1.41.1');
    assert.notEqual(changed, source);
    writeFileSync(script, changed);
    const after = render(chart, args);
    const checksum = (rendered, name) => {
      const deployment = rendered.objects.find(o => o.kind === 'Deployment' && o.metadata.name === name);
      const value = deployment.spec.template.metadata.annotations['checksum/settings'];
      assert.match(value, /^[a-f0-9]{64}$/);
      return value;
    };
    const pool = 'falcone-bbx-alpha-functions-pool-beta';
    const alpha = 'falcone-bbx-alpha-functions';
    assert.notEqual(checksum(after, pool), checksum(before, pool));
    assert.equal(checksum(after, alpha), checksum(before, alpha));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
