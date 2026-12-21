import { createServer } from 'node:https';
import { request } from 'node:http';
import { readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function target(method, path, settings) {
  if (method !== 'GET') return null;
  if (path === '/realms/in-falcone-platform/protocol/openid-connect/certs') return settings.keycloak;
  if (/^\/v1\/platform\/functions\/[A-Za-z0-9_-]+\/components\/sha256:[a-f0-9]{64}(?:\.signature\.json)?$/.test(path))
    return settings.controlPlane;
  return null;
}
export function serve() {
  const settings = JSON.parse(readFileSync('/settings/settings.json', 'utf8'));
  return createServer({ key: readFileSync('/tls/tls.key'), cert: readFileSync('/tls/tls.crt') }, (req, res) => {
    const origin = target(req.method, req.url, settings);
    if (!origin) { res.writeHead(404); res.end(); return; }
    const url = new URL(origin);
    const upstream = request({ hostname: url.hostname, port: url.port || 80, method: 'GET', path: req.url,
      headers: req.headers.authorization ? { authorization: req.headers.authorization } : {}, timeout: 15000 }, response => {
      res.writeHead(response.statusCode, response.headers); response.pipe(res);
    });
    upstream.on('timeout', () => upstream.destroy());
    upstream.on('error', () => { if (!res.headersSent) res.writeHead(503); res.end(); });
    upstream.end();
  }).listen(8443, '127.0.0.1');
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try { serve(); } catch { console.error('alpha TLS relay refused'); process.exitCode = 1; }
}
