// Startup and liveness probe. The worker reads the engine certificate and its signing key once, so it
// must be restarted when they change. It is restarted only once the engine already serves the new
// certificate, or accepts the new key: restarting earlier would stop a worker that still works.
// Never log keys, assertions or errors.
import { createHash, createPrivateKey, sign } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { connect } from 'node:tls';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function engineServes(ca, env = process.env, open = connect) {
  const { hostname, port } = new URL(env.NATIVE_WORKER_ENGINE_URL);
  return new Promise(resolve => {
    const socket = open({ host: hostname, servername: hostname, port: Number(port || 443), ca });
    const done = served => { socket.destroy(); resolve(served); };
    socket.setTimeout(3000, () => done(false));
    socket.once('secureConnect', () => done(true));
    socket.once('error', () => done(false));
  });
}

// The engine authenticates an empty begin and then answers 400 before any task is touched.
export async function engineAccepts(key, env = process.env, { read = readFile, fetchImpl = fetch } = {}) {
  const scope = JSON.parse(await read('/config/scope.json', 'utf8'));
  const iat = Math.floor(Date.now() / 1000);
  const encode = v => Buffer.from(JSON.stringify(v)).toString('base64url');
  const unsigned = `${encode({ alg: 'EdDSA', typ: 'JWT', kid: env.NATIVE_WORKER_KEY_ID })}.${encode({
    iss: env.NATIVE_WORKER_ISSUER, aud: env.NATIVE_WORKER_AUDIENCE, sub: env.NATIVE_WORKER_CALLER,
    tenantId: scope.tenantId, workspaceId: scope.workspaceId, actorSubject: env.NATIVE_WORKER_ACTOR_SUBJECT,
    iat, nbf: iat, exp: iat + 60 })}`;
  const assertion = `${unsigned}.${sign(null, Buffer.from(unsigned), createPrivateKey(key)).toString('base64url')}`;
  const response = await fetchImpl(`${new URL(env.NATIVE_WORKER_ENGINE_URL).origin}/worker/begin`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
    headers: { authorization: `Bearer ${assertion}`, 'content-type': 'application/json' }, body: '{}',
  });
  await response.body?.cancel();
  return response.status === 400;
}

export async function probe(mode, { env = process.env, read = readFile, write = writeFile, fetchImpl = fetch,
  serves = engineServes, accepts = engineAccepts } = {}) {
  const ca = await read(env.NODE_EXTRA_CA_CERTS);
  const key = await read(env.NATIVE_WORKER_SIGNING_KEY_FILE);
  if (mode === 'startup') await write('/state/loaded.json', JSON.stringify({ ca: digest(ca), key: digest(key) }));
  const live = await fetchImpl(`http://127.0.0.1:${env.WORKER_HEALTH_PORT}/livez`, { signal: AbortSignal.timeout(3000) });
  await live.body?.cancel();
  if (!live.ok) return false;
  if (mode === 'startup') return true;
  const loaded = JSON.parse(await read('/state/loaded.json', 'utf8'));
  if (digest(ca) !== loaded.ca && await serves(ca, env)) return false;
  if (digest(key) !== loaded.key && await accepts(key, env).catch(() => false)) return false;
  return true;
}

if (process.argv[1]?.endsWith('/probe.mjs')) {
  probe(process.argv[2]).then(ok => process.exit(ok ? 0 : 1), () => process.exit(1));
}
