import { realpathSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createPublicKey } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const artifactDigest = 'sha256:5b1f5a4e00c1000d76ec9fa6bb2e40e1b80d0d170270b7bb23bee1275ab2b4e4';
export function configuration(ids, settings, publicPem) {
  const fn = ids.functions?.[0];
  if (![ids.tenantId, ids.workspaceId, fn?.functionId].every(v => typeof v === 'string' && v.length > 0) || fn.artifactDigest !== artifactDigest)
    throw new Error('proof component binding refused');
  const key = createPublicKey(publicPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('component public key refused');
  const publicKey = Buffer.from(key.export({ format: 'jwk' }).x, 'base64url');
  if (publicKey.length !== 32) throw new Error('component public key refused');
  const q = JSON.stringify;
  const worker = [
    'version = 2', 'listen_port = 8080', 'control_port = 8082', 'probe_port = 8081',
    'startup_probe_path = "/startupz"', 'readiness_probe_path = "/readyz"', 'concurrency = 1',
    'interactive_profiles = ["python@0.25.1"]', 'default_wall_clock_ms = 300000', 'max_wall_clock_ms = 600000',
    'default_memory_bytes = 536870912', 'max_memory_bytes = 536870912',
    'cache_path = "/var/cache/falcone-worker"', 'artifact_path = "/var/lib/falcone/artifacts"',
    'pool_id = "falcone-staging-python-alpha"',
    `falcone_api_endpoint = ${q(settings.controlPlane)}`, `falcone_dispatcher_endpoint = ${q(settings.controlPlane)}`,
    '[egress]', 'allow_list = []', '[service_identity]', 'dispatcher_client_id = "falcone-native-dispatcher"',
    `namespace = ${q(settings.namespace)}`, `execution_namespaces = [${q(settings.namespace)}]`,
    `tenant = ${q(ids.tenantId)}`, `workspace = ${q(ids.workspaceId)}`, '[service_identity.audiences]',
    ...Object.entries(settings.audiences).map(([role, audience]) => `${q(role)} = ${q(audience)}`),
    '[[service_identity.issuers]]', `issuer = ${q(settings.issuer)}`,
    `jwks_endpoint = ${q(settings.jwksEndpoint)}`, 'ca_certificate_path = "/etc/falcone/identity-ca/ca.der"', '',
  ].join('\n');
  return { worker, components: [{ action_id: fn.functionId, digest: fn.artifactDigest }],
    root: { public_key: [...publicKey], builder: settings.signingBuilder } };
}

export async function configure() {
  const settings = JSON.parse(await readFile('/settings/settings.json', 'utf8'));
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(settings.signingKeyId)) throw new Error('key id refused');
  let bytes;
  for (;;) {
    try { bytes = await readFile('/ids/ids.json', 'utf8'); break; }
    catch (error) { if (error.code !== 'ENOENT') throw error; await new Promise(r => setTimeout(r, 5000)); }
  }
  const config = configuration(JSON.parse(bytes), settings, await readFile('/public/public-key'));
  await writeFile('/config/worker.toml', config.worker);
  await writeFile('/components/components.json', JSON.stringify(config.components));
  await writeFile(`/roots/${settings.signingKeyId}.json`, JSON.stringify(config.root));
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  configure().catch(() => { console.error('alpha worker configuration refused'); process.exitCode = 1; });
