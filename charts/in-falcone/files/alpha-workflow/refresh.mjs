// Never log responses, credentials or exception details.
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
export async function refreshOnce({ env = process.env, fetchImpl = fetch, read = readFile, write = writeFile, move = rename, remove = unlink, now = Date.now } = {}) {
  const { scope } = JSON.parse(await read('/config/worker.json', 'utf8'));
  const response = await fetchImpl(`${env.KEYCLOAK_JWKS_URL.replace(/\/certs$/, '/token')}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: `sa-alpha-proof-invoker-${scope.workspaceId}`,
      client_secret: (await read('/invoke-route/value', 'utf8')).trim() }),
  });
  if (!response.ok) throw new Error('RETRY');
  const token = await response.json();
  const config = JSON.parse(await read('/config/worker.json', 'utf8'));
  const [header, payload] = String(token.access_token).split('.').slice(0, 2).map(p => JSON.parse(Buffer.from(p, 'base64url')));
  const trust = config.serviceCredentialTrust;
  if (header.alg !== 'RS256' || header.kid !== trust.keyId || payload.iss !== trust.issuer ||
      ![payload.aud].flat().includes(trust.audience)) throw new Error('RETRY');
  const remaining = Math.min(Number(token.expires_in), payload.exp - now() / 1000);
  if (!Number.isFinite(remaining) || remaining < 10) throw new Error('RETRY');
  const path = '/invoke/credential';
  // Remove a partial file from an earlier failed write. A completed file is
  // always mode 0400 and replaced with rename on the same memory filesystem.
  await remove(`${path}.next`).catch(() => {});
  await write(`${path}.next`, token.access_token, { mode: 0o400, flag: 'wx' });
  await move(`${path}.next`, path);
  return Math.max(1000, Math.floor(remaining * 700));
}
export async function refresh({ once = refreshOnce, wait = sleep } = {}) {
  for (;;) {
    let delay = 5000;
    try { delay = await once(); } catch { /* Seed may not have registered the client yet. */ }
    await wait(delay);
  }
}
if (process.argv[1]?.endsWith('/refresh.mjs')) {
  process.once('SIGTERM', () => process.exit(0));
  refresh();
}
