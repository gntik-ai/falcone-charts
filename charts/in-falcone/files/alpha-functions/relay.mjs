import { createServer } from 'node:https';
import { request } from 'node:http';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export function target(method, path, settings) {
  if (method !== 'GET') return null;
  if (path === '/v1/platform/functions/components') return settings.controlPlane;
  if (path === '/realms/in-falcone-platform/protocol/openid-connect/certs') return settings.keycloak;
  if (/^\/v1\/platform\/functions\/[A-Za-z0-9_-]+\/components\/sha256:[a-f0-9]{64}(?:\.signature\.json)?$/.test(path))
    return settings.controlPlane;
  return null;
}
// Pinned worker contract: DOMAIN (L7), ordered Provenance (L11-L17),
// Evidence.signature: Vec<u8> (L21-L25), signing_message (L36-L40):
// https://github.com/gntik-ai/falcone-serverless/blob/d7ced5210902eea6ceb76faa2b6eebbceda5c248/worker/src/artifact_signature.rs#L7-L40
export function verifyArtifact(raw, evidence, digest, settings, publicPem) {
  const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === names.split(',').sort().join(',');
  if (!fields(evidence, 'key_id,provenance,signature') || evidence.key_id !== settings.signingKeyId) return false;
  const p = evidence.provenance;
  if (!fields(p, 'version,revision,artifact_digest,source_digest,builder') || p.version !== 1
    || typeof p.revision !== 'string' || !p.revision || p.artifact_digest !== digest
    || !/^sha256:[a-f0-9]{64}$/.test(p.source_digest) || !settings.signingBuilder || p.builder !== settings.signingBuilder
    || `sha256:${createHash('sha256').update(raw).digest('hex')}` !== digest
    || !Array.isArray(evidence.signature) || evidence.signature.length !== 64
    || !evidence.signature.every(b => Number.isInteger(b) && b >= 0 && b <= 255)) return false;
  const key = createPublicKey(publicPem);
  if (key.asymmetricKeyType !== 'ed25519') return false;
  const message = Buffer.concat([Buffer.from('falcone.function-artifact.v1\0'), Buffer.from(JSON.stringify({
    version: p.version, revision: p.revision, artifact_digest: p.artifact_digest, source_digest: p.source_digest, builder: p.builder,
  }))]);
  return verify(null, message, key, Buffer.from(evidence.signature));
}
// Poll file contents: Kubernetes projected volumes replace symlinks, not files.
export function reloadTLS(server, directory = '/tls') {
  let previous;
  const timer = setInterval(() => {
    try {
      const key = readFileSync(`${directory}/tls.key`);
      const cert = readFileSync(`${directory}/tls.crt`);
      if (previous && key.equals(previous.key) && cert.equals(previous.cert)) return;
      // Node validates the pair before replacing the context for new connections.
      server.setSecureContext({ key, cert });
      previous = { key, cert };
    } catch { /* Keep serving the last valid pair and retry; never log TLS material. */ }
  }, 2000);
  timer.unref();
  server.on('close', () => clearInterval(timer));
}
export function serve() {
  const settings = JSON.parse(readFileSync('/settings/settings.json', 'utf8'));
  const server = createServer({ key: readFileSync('/tls/tls.key'), cert: readFileSync('/tls/tls.crt') }, (req, res) => {
    const verification = /^\/internal\/verify\/(sha256:[a-f0-9]{64})(?:\/(\.fetch-[a-z0-9_]+))?$/.exec(req.url);
    if (req.method === 'GET' && verification) {
      let valid = false;
      try {
        const digest = verification[1];
        const base = `/artifacts/${digest.slice(7)}`;
        const component = verification[2] ? `/artifacts/${verification[2]}/component` : `${base}.wasm`;
        const signature = verification[2] ? `/artifacts/${verification[2]}/signature` : `${base}.signature.json`;
        if (statSync(component).size > 64 * 1024 * 1024 || statSync(signature).size > 16 * 1024) throw new Error('size refused');
        valid = verifyArtifact(readFileSync(component), JSON.parse(readFileSync(signature, 'utf8')),
          digest, settings, readFileSync('/public/public-key'));
      } catch { /* Never log evidence or exception details. */ }
      res.writeHead(valid ? 204 : 422); res.end(); return;
    }
    const origin = target(req.method, req.url, settings);
    if (!origin) { res.writeHead(404); res.end(); return; }
    const url = new URL(origin);
    const upstream = request({ hostname: url.hostname, port: url.port || 80, method: 'GET', path: req.url,
      headers: { ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}),
        ...(req.headers['if-none-match'] ? { 'if-none-match': req.headers['if-none-match'] } : {}) }, timeout: 15000 }, response => {
      res.writeHead(response.statusCode, response.headers); response.pipe(res);
    });
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(503); res.end(); });
    upstream.end();
  });
  reloadTLS(server);
  return server.listen(8443, '127.0.0.1');
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const server = serve();
    process.once('SIGTERM', () => {
      const deadline = setTimeout(() => process.exit(0), 5000);
      server.close(() => { clearTimeout(deadline); process.exit(0); });
      server.closeIdleConnections();
    });
  } catch { console.error('alpha TLS relay refused'); process.exitCode = 1; }
}
