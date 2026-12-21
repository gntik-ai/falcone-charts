// This token exists only in a memory-backed emptyDir. Never log upstream errors.
import { readFile, writeFile } from 'node:fs/promises';
export async function authenticate({env = process.env, read = readFile, write = writeFile, request = fetch} = {}) {
  try {
    const jwt = await read('/var/run/secrets/kubernetes.io/serviceaccount/token', 'utf8');
    const response = await request(`${env.ALPHA_PROOF_BAO_URL}/v1/auth/kubernetes/login`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
      headers: {'content-type':'application/json'},
      body: JSON.stringify({role:'alpha-proof-seed', jwt}),
    });
    if (!response.ok) throw new Error();
    const token = (await response.json()).auth?.client_token;
    if (!token) throw new Error();
    await write('/auth/token', token, {mode:0o400, flag:'wx'});
  } catch { throw new Error('ALPHA_PROOF_BAO_AUTH_FAILED'); }
}
if (process.argv[1]?.endsWith('/auth.mjs')) authenticate().catch(() => {
  process.stderr.write('ALPHA_PROOF_BAO_AUTH_FAILED\n'); process.exitCode = 1;
});
