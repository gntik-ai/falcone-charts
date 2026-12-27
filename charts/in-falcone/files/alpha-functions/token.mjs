import { realpathSync } from 'node:fs';
import { readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

export async function acquire({ read = readFile, write = writeFile, request = fetch } = {}) {
  const settings = JSON.parse(await read('/settings/settings.json', 'utf8'));
  const ids = JSON.parse(await read('/ids/ids.json', 'utf8'));
  if (typeof ids.workspaceId !== 'string' || !ids.workspaceId) throw new Error('workspace missing');
  const secret = await read('/fetch-secret/value');
  try {
    if (secret.length !== 64 || !/^[a-f0-9]{64}$/.test(secret.toString())) throw new Error('fetch credential refused');
    const response = await request(settings.fetchTokenUrl, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials',
        client_id: `sa-alpha-proof-fetcher-${ids.workspaceId}`, client_secret: secret.toString() }),
    });
    if (!response.ok) throw new Error('token refused');
    const body = await response.json();
    if (body.token_type?.toLowerCase() !== 'bearer' || typeof body.access_token !== 'string'
      || !body.access_token || /\s/.test(body.access_token)) throw new Error('token refused');
    const lifetime = Number(body.expires_in ?? 60);
    if (!Number.isFinite(lifetime) || lifetime <= 0) throw new Error('token lifetime refused');
    await write('/credential/token', body.access_token, { mode: 0o600 });
    return Math.max(1000, Math.min(60000, lifetime * 700));
  } finally { secret.fill(0); }
}
export async function refresh({ once = () => acquire({ write: async (path, value) => {
  await unlink(`${path}.next`).catch(error => { if (error.code !== 'ENOENT') throw error; });
  await writeFile(`${path}.next`, value, { mode: 0o600, flag: 'wx' });
  await rename(`${path}.next`, path);
} }), wait = sleep } = {}) {
  for (;;) {
    let delay = 5000;
    try { delay = await once(); }
    catch { console.error('alpha fetch token refresh refused; retrying in 5 seconds'); }
    await wait(delay);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.once('SIGTERM', () => process.exit(0));
  (process.argv.includes('--refresh') ? refresh() : acquire()).catch(() => { console.error('alpha fetch token acquisition refused'); process.exitCode = 1; });
}
