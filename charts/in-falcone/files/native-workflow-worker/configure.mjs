// Init containers of the native workflow worker feature. Public settings only.
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

// Engine pod: add the worker's public key to the engine configuration the alpha settings wrote.
export async function trustWorker({ read = readFile, write = writeFile } = {}) {
  const { issuer, audience, caller, keyId } = JSON.parse(await read('/native-settings/identity.json', 'utf8'));
  const engine = JSON.parse(await read('/config/engine.json', 'utf8'));
  engine.hostedWorkerIdentity = { issuer, audience, caller, keyId,
    verificationKey: await read('/public/native-worker/public-key', 'utf8') };
  await write('/config/engine.json', JSON.stringify(engine));
}

// Worker pod: the engine's own worker serves functions.invoke in its one workspace, so the native
// worker leaves that workspace's Functions out. The id is also the scope of the rotated-key check.
export async function workerSettings({ read = readFile, write = writeFile, wait = sleep } = {}) {
  for (;;) {
    try {
      const { tenantId, flowsWorkspaceId: workspaceId } = JSON.parse(await read('/ids/ids.json', 'utf8'));
      if (![tenantId, workspaceId].every(v => typeof v === 'string' && v.trim())) throw new Error('IDS_NOT_READY');
      await write('/config/scope.json', JSON.stringify({ tenantId, workspaceId }));
      // NATIVE_WORKER_CONFIG_FILE: keys omit the NATIVE_WORKER_ prefix; the value is comma-separated.
      await write('/config/native.json', JSON.stringify({ EXCLUDE_FUNCTIONS_WORKSPACES: workspaceId }));
      return;
    } catch { await wait(5000); }
  }
}

if (process.argv[1]?.endsWith('/configure.mjs')) {
  (process.argv[2] === 'engine' ? trustWorker() : workerSettings())
    .catch(() => { console.error('NATIVE_WORKER_CONFIG_FAILED'); process.exitCode = 1; });
}
