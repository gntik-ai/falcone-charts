{{- define "in-falcone.functionBuildUploadScript" -}}
import {createServer} from 'node:https';
import {request} from 'node:http';
import {readFileSync} from 'node:fs';
// Poll file contents: Kubernetes projected volumes replace symlinks, not files.
function reloadTLS(server, directory = '/tls') {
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
const server = createServer({key: readFileSync('/tls/tls.key'), cert: readFileSync('/tls/tls.crt')}, (req, res) => {
  // Uploads only. Authentication and build ownership are checked by Falcone.
  if (req.method !== 'POST' || !/^\/v1\/internal\/function-builds\/[A-Za-z0-9_-]+\/result$/.test(req.url)) {
    res.writeHead(404); res.end(); return;
  }
  const upstream = request({hostname: '127.0.0.1', port: 8080, method: 'POST', path: req.url,
    headers: {'content-type': req.headers['content-type'] || 'application/octet-stream',
      ...(req.headers.authorization ? {authorization: req.headers.authorization} : {})}, timeout: 60000}, response => {
    res.writeHead(response.statusCode); response.pipe(res);
  });
  upstream.on('timeout', () => upstream.destroy());
  upstream.on('error', () => {if (!res.headersSent) res.writeHead(503); res.end();});
  req.on('aborted', () => upstream.destroy());
  req.pipe(upstream);
});
reloadTLS(server);
server.listen(8444, '0.0.0.0');
{{- end -}}
