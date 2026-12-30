// Worker configuration of a named-workspace pool. It reuses the alpha pool's script, which stays
// unchanged, and differs in its pool id, concurrency, language profiles, secrets endpoint, readiness delay and in starting with no component: a named pool's
// components arrive only through its own workspace-scoped fetch credential.
import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { artifactDigest, configuration } from '../alpha-functions/configure.mjs';

const alphaPool = 'pool_id = "falcone-staging-python-alpha"';
const alphaConcurrency = 'concurrency = 1';
const alphaProfiles = 'interactive_profiles = ["python@0.25.1"]';
const poolProfiles = ['python@0.25.1', 'javascript@1.41.0', 'go@0.44.0', 'java@0.14.1', 'dotnet@0.8.0-preview00011'];

export function poolConfiguration(ids, settings, publicPem) {
  // RegExp.test would accept a missing value as the text "undefined".
  const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
  if (![ids.tenantId, ids.workspaceId].every(id => matches(id, /^[A-Za-z0-9_-]{1,128}$/))
    || !matches(ids.pool?.profile, /^[a-z0-9-]{1,63}$/) || ids.functions?.length !== 0)
    throw new Error('pool binding refused');
  // The placeholder satisfies the alpha script's proof binding and is dropped from the result.
  const { worker, root } = configuration({ ...ids, functions: [{ functionId: 'none', artifactDigest }] }, settings, publicPem);
  if (!worker.includes(alphaPool)) throw new Error('pool id not found');
  if (!worker.includes(alphaProfiles)) throw new Error('interactive profiles not found');
  if (!worker.includes(alphaConcurrency)) throw new Error('concurrency not found');
  // The control plane's secrets-only Service, named after its public one.
  const secretsEndpoint = `http://${new URL(settings.controlPlane).hostname}-secrets.${settings.namespace}.svc.cluster.local:8096/v1/internal/host-secrets`;
  // The two added keys are top-level, so they stay beside pool_id and ahead of the first table.
  return { worker: worker.replace(alphaPool, [`pool_id = ${JSON.stringify(ids.pool.profile)}`,
    `secrets_endpoint = ${JSON.stringify(secretsEndpoint)}`, 'ready_after_prepare_ms = 480000'].join('\n'))
    .replace(alphaConcurrency, 'concurrency = 4')
    .replace(alphaProfiles, `interactive_profiles = ${JSON.stringify(poolProfiles)}`), components: [], root };
}

export async function configure() {
  const settings = JSON.parse(await readFile('/settings/settings.json', 'utf8'));
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(settings.signingKeyId)) throw new Error('key id refused');
  const config = poolConfiguration(JSON.parse(await readFile('/ids/ids.json', 'utf8')), settings, await readFile('/public/public-key'));
  await writeFile('/config/worker.toml', config.worker);
  await writeFile('/components/components.json', JSON.stringify(config.components));
  await writeFile(`/roots/${settings.signingKeyId}.json`, JSON.stringify(config.root));
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  configure().catch(() => { console.error('pool worker configuration refused'); process.exitCode = 1; });
