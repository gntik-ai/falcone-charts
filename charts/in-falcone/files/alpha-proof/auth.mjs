// This token exists only in a memory-backed emptyDir. Never log upstream errors.
import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleepFor } from 'node:timers/promises';
export async function authenticate({env = process.env, read = readFile, write = writeFile,
  request = fetch, sleep = sleepFor, now = () => performance.now()} = {}) {
  try {
    const deadline = now() + 120000;
    const jwt = await read('/var/run/secrets/kubernetes.io/serviceaccount/token', 'utf8');
    let response, delay = 1000;
    while (true) {
      const remaining = deadline - now();
      if (remaining <= 0) throw new Error();
      try {
        response = await request(`${env.ALPHA_PROOF_BAO_URL}/v1/auth/kubernetes/login`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.ceil(Math.min(30000, remaining))),
          headers: {'content-type':'application/json'},
          body: JSON.stringify({role:'alpha-proof-seed', jwt}),
        });
      } catch {
        response = undefined;
      }
      if (response?.ok) break;
      if (response && response.status !== 429 && !(response.status >= 500 && response.status <= 599)) throw new Error();
      const wait = Math.min(delay, deadline - now());
      if (wait <= 0) throw new Error();
      await sleep(wait);
      delay = Math.min(delay * 2, 15000);
    }
    const token = (await response.json()).auth?.client_token;
    if (!token) throw new Error();
    await write('/auth/token', token, {mode:0o400, flag:'wx'});
  } catch { throw new Error('ALPHA_PROOF_BAO_AUTH_FAILED'); }
}
if (process.argv[1]?.endsWith('/auth.mjs')) authenticate().catch(() => {
  process.stderr.write('ALPHA_PROOF_BAO_AUTH_FAILED\n'); process.exitCode = 1;
});
