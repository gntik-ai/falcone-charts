// Resolve the updater-managed image's public OCI metadata, never a GitHub API.
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
const digest = bytes => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
export async function identity(image, request = fetch) {
  const match = /^ghcr\.io\/(gntik-ai\/in-falcone-control-plane)(?::(git-[a-f0-9]{7,40})|@(sha256:[a-f0-9]{64}))$/.exec(image);
  if (!match) throw new Error('PROOF_IMAGE_REFUSED');
  const [, repo, tag, pinned] = match;
  const tokenResponse = await request(`https://ghcr.io/token?service=ghcr.io&scope=repository:${repo}:pull`, {redirect: 'error', signal: AbortSignal.timeout(30000)});
  if (!tokenResponse.ok) throw new Error('PROOF_IMAGE_UNAVAILABLE');
  const {token} = await tokenResponse.json();
  const get = async (path, expected) => {
    const response = await request(`https://ghcr.io/v2/${repo}/${path}`, {
      headers: {authorization: `Bearer ${token}`, accept: 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json'},
      redirect: path.startsWith('blobs/') ? 'follow' : 'error', signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error('PROOF_IMAGE_UNAVAILABLE');
    const bytes = Buffer.from(await response.arrayBuffer());
    if (expected && digest(bytes) !== expected) throw new Error('PROOF_IMAGE_MISMATCH');
    return {value: JSON.parse(bytes), digest: digest(bytes)};
  };
  let manifest = await get(`manifests/${pinned ?? tag}`, pinned);
  const imageDigest = manifest.digest;
  if (manifest.value.manifests) {
    const arch = {x64:'amd64', arm64:'arm64'}[process.arch];
    const child = manifest.value.manifests.find(m => m.platform?.os === 'linux' && m.platform.architecture === arch);
    if (!child) throw new Error('PROOF_IMAGE_PLATFORM');
    manifest = await get(`manifests/${child.digest}`, child.digest);
  }
  const configDigest = manifest.value.config?.digest;
  if (!/^sha256:[a-f0-9]{64}$/.test(configDigest)) throw new Error('PROOF_IMAGE_MISMATCH');
  const config = await get(`blobs/${configDigest}`, configDigest);
  const commit = config.value.config?.Labels?.['org.opencontainers.image.revision'];
  if (!/^[a-f0-9]{40}$/.test(commit) || (tag && !commit.startsWith(tag.slice(4)))) throw new Error('PROOF_IMAGE_COMMIT');
  return {commit, imageDigest};
}
export async function prepare(env = process.env, resolve = identity) {
  const {commit, imageDigest} = await resolve(env.FALCONE_PROOF_IMAGE);
  env.ALPHA_PROOF_COMMIT = commit;
  env.ALPHA_PROOF_IMAGE_DIGEST = imageDigest;
  // Pod UID changes on every attempt, including a failed hook's replacement.
  if (!/^[a-f0-9-]{36}$/.test(env.ALPHA_PROOF_RUN_ID)) throw new Error('PROOF_RUN_ID');
  env.ALPHA_PROOF_EVIDENCE_CONFIGMAP = `alpha-proof-${env.FALCONE_PROOF_JOURNEY}-${env.ALPHA_PROOF_RUN_ID}`;
}
if (process.env.FALCONE_PROOF_IMAGE && process.argv[1] && pathToFileURL(process.argv[1]).href !== import.meta.url) {
  try { await prepare(); } catch { process.stderr.write('ALPHA_PROOF_IMAGE_IDENTITY_FAILED\n'); process.exit(1); }
}
