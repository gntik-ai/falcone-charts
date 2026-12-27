import { createServer } from 'node:https';
import { request } from 'node:http';
import { readFileSync } from 'node:fs';
// TLS stays on the loopback relay; the pinned engine has an HTTP listener.
const server = createServer({ key: readFileSync('/tls/tls.key'), cert: readFileSync('/tls/tls.crt') }, (req, res) => {
  const upstream = request({ hostname: '127.0.0.1', port: 8080, method: req.method, path: req.url, headers: req.headers }, response => {
    res.writeHead(response.statusCode, response.headers); response.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(503); res.end(); });
  req.pipe(upstream);
}).listen(8443);
process.once('SIGTERM', () => {
  const deadline = setTimeout(() => process.exit(0), 5000);
  server.close(() => { clearTimeout(deadline); process.exit(0); });
  server.closeIdleConnections();
});
