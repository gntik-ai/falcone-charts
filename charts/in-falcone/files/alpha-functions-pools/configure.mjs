// Worker configuration of a named-workspace pool. It reuses the alpha pool's script, which stays
// unchanged, and differs only in its pool id and in starting with no component: a named pool's
// components arrive only through its own workspace-scoped fetch credential.
import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { artifactDigest, configuration } from '../alpha-functions/configure.mjs';

const alphaPool = 'pool_id = "falcone-staging-python-alpha"';

export function poolConfiguration(ids, settings, publicPem) {
  // RegExp.test would accept a missing value as the text "undefined".
  const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
  if (![ids.tenantId, ids.workspaceId].every(id => matches(id, /^[A-Za-z0-9_-]{1,128}$/))
    || !matches(ids.pool?.profile, /^[a-z0-9-]{1,63}$/) || ids.functions?.length !== 0)
    throw new Error('pool binding refused');
  // The placeholder satisfies the alpha script's proof binding and is dropped from the result.
  const { worker, root } = configuration({ ...ids, functions: [{ functionId: 'none', artifactDigest }] }, settings, publicPem);
  if (!worker.includes(alphaPool)) throw new Error('pool id not found');
  return { worker: worker.replace(alphaPool, `pool_id = ${JSON.stringify(ids.pool.profile)}`), components: [], root };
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
