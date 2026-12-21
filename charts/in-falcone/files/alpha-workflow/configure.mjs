// Public configuration only. No fallback scope: wait for #2219's seed ConfigMap.
import { readFile, writeFile } from 'node:fs/promises';
import { createPublicKey } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
export function proofScope(ids) {
  const { tenantId, flowsWorkspaceId: workspaceId } = ids;
  if (![tenantId, workspaceId].every(v => typeof v === 'string' && v.trim())) throw new Error('IDS_NOT_READY');
  return { tenantId, workspaceId };
}
export async function realmTrust(env, fetchImpl = fetch) {
  const get = async url => {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok) throw new Error('REALM_NOT_READY');
    return response.json();
  };
  const realmBase = env.KEYCLOAK_JWKS_URL.replace(/\/protocol\/openid-connect\/certs$/, '');
  // Discover through the same internal base used for token requests. Keycloak
  // may derive its issuer from that request host rather than the public host.
  const discovery = await get(`${realmBase}/.well-known/openid-configuration`);
  if (typeof discovery.issuer !== 'string' || !discovery.issuer.trim()) throw new Error('REALM_NOT_READY');
  const jwks = await get(env.KEYCLOAK_JWKS_URL);
  // The realm's public endpoint identifies its active signing key; JWKS also
  // contains passive keys, so selecting its first RSA key would be incorrect.
  const realm = await get(realmBase);
  const active = createPublicKey(`-----BEGIN PUBLIC KEY-----\n${realm.public_key}\n-----END PUBLIC KEY-----`).export({ type: 'spki', format: 'pem' });
  const key = jwks.keys.find(k => k.kty === 'RSA' && k.alg === 'RS256' && k.use === 'sig' &&
    createPublicKey({ key: k, format: 'jwk' }).export({ type: 'spki', format: 'pem' }) === active);
  if (!key?.kid || !env.KEYCLOAK_AUDIENCE) throw new Error('REALM_NOT_READY');
  return { issuer: discovery.issuer, audience: env.KEYCLOAK_AUDIENCE, keyId: key.kid, verificationKey: active };
}
export async function configure(env = process.env, { read = readFile, write = writeFile, wait = sleep, trust = realmTrust } = {}) {
  let scope;
  for (;;) {
    try { scope = proofScope(JSON.parse(await read('/ids/ids.json', 'utf8'))); break; }
    catch { await wait(5000); }
  }
  const base = JSON.parse(await read('/settings/identity.json', 'utf8'));
  if (env.ALPHA_ROLE === 'engine') {
    const facadeIdentity = { ...base.facadeIdentity, verificationKey: await read('/public/facade/public-key', 'utf8') };
    const workerIdentity = { ...base.workerIdentity, verificationKey: await read('/public/worker/public-key', 'utf8') };
    delete workerIdentity.actorSubject;
    await write('/config/engine.json', JSON.stringify({ facadeIdentity, workerIdentity, workerScope: scope, invokeRouteSecret: base.invokeRouteSecret }));
  } else {
    let serviceCredentialTrust;
    for (;;) {
      try { serviceCredentialTrust = await trust(env); break; }
      catch { await wait(5000); }
    }
    await write('/config/worker.json', JSON.stringify({ scope, engineOrigin: base.engineOrigin,
      falconeOrigin: base.falconeOrigin, invokeRoute: { schemaVersion: 1, invokeRouteSecret: base.invokeRouteSecret },
      serviceCredentialTrust, workerIdentity: base.workerIdentity }));
  }
}
if (process.argv[1]?.endsWith('/configure.mjs')) configure().catch(() => { console.error('ALPHA_CONFIG_FAILED'); process.exitCode = 1; });
