{{- define "in-falcone.functionBuildUploadScript" -}}
import {createServer} from 'node:https';
import {request} from 'node:http';
import {readFileSync} from 'node:fs';
import {Transform} from 'node:stream';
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
// Pod IPs identify callers on the direct pod-to-relay connection; never trust a header.
// Falcone still authenticates tokens and checks ownership for both routes.
const packageReads = new Map();
const server = createServer({key: readFileSync('/tls/tls.key'), cert: readFileSync('/tls/tls.crt')}, (req, res) => {
  const upload = req.method === 'POST' && /^\/v1\/internal\/function-builds\/([A-Za-z0-9_-]+)\/result$/.exec(req.url);
  const download = req.method === 'GET' && /^\/v1\/internal\/function-builds\/([A-Za-z0-9_-]+)\/packages\/[a-f0-9]{64}$/.exec(req.url);
  let bytes = 0;
  // Never log a raw URL, query, authorization, or unvalidated identifier/method.
  const method = ['GET', 'POST', 'HEAD', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'].includes(req.method) ? req.method : 'OTHER';
  let finalized = false;
  let release = () => {};
  const finalize = () => {
    if (finalized) return;
    finalized = true;
    req.socket.removeListener('close', onSocketClose);
    release();
    console.log(JSON.stringify({method, build: (upload || download)?.[1] || null,
      status: res.headersSent ? res.statusCode : null, bytes, complete: res.writableFinished}));
  };
  const onSocketClose = () => { res.destroy(); finalize(); };
  req.socket.once('close', onSocketClose);
  res.once('finish', finalize);
  res.once('close', finalize);
  if ((!upload && !download) || (download && (req.headers['transfer-encoding'] !== undefined ||
      (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')))) {
    res.writeHead(404); res.end(); return;
  }
  const pod = req.socket.remoteAddress;
  if (download && (packageReads.get(pod) || 0) >= 4) {
    res.writeHead(429); res.end(); return;
  }
  let timer;
  let responseStream;
  if (download) packageReads.set(pod, (packageReads.get(pod) || 0) + 1);
  const abort = () => { res.destroy(); finalize(); };
  const upstream = request({hostname: '127.0.0.1', port: 8080, method: req.method, path: req.url,
    headers: {...(upload ? {'content-type': req.headers['content-type'] || 'application/octet-stream'} : {}),
      ...(req.headers.authorization ? {authorization: req.headers.authorization} : {})}, timeout: 60000}, response => {
    responseStream = response;
    if (finalized) { response.destroy(); return; }
    if (!download) { res.writeHead(response.statusCode); response.on('data', chunk => { bytes += chunk.length; }); response.pipe(res); return; }
    const length = response.headers['content-length'];
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > 10 * 1024 * 1024)) { abort(); return; }
    const headers = {};
    for (const name of ['content-type', 'content-length']) {
      if (response.headers[name] !== undefined) headers[name] = response.headers[name];
    }
    res.sendDate = false;
    res.writeHead(response.statusCode, headers);
    // Transform plus pipe propagates backpressure all the way to Falcone.
    const bounded = new Transform({transform(chunk, encoding, callback) {
      if (bytes + chunk.length > 10 * 1024 * 1024) { abort(); callback(); return; }
      bytes += chunk.length;
      callback(null, chunk);
    }});
    response.on('aborted', abort);
    response.on('error', abort);
    response.pipe(bounded).pipe(res);
    res.once('close', () => bounded.destroy());
  });
  release = () => {
    clearTimeout(timer);
    if (download || !res.writableFinished) {
      upstream.destroy();
      responseStream?.destroy();
    } else {
      // Falcone can reject an upload before reading it. Drain the client body
      // so clients that finish sending before reading can receive that answer.
      req.unpipe(upstream);
      req.resume();
      upstream.end();
    }
    if (download) {
      const remaining = packageReads.get(pod) - 1;
      if (remaining) packageReads.set(pod, remaining); else packageReads.delete(pod);
    }
  };
  if (download) timer = setTimeout(abort, 60000);
  upstream.on('timeout', () => download ? abort() : upstream.destroy());
  upstream.on('error', () => {
    if (finalized) return;
    if (download && res.headersSent) { abort(); return; }
    if (!res.headersSent) res.writeHead(503);
    res.end();
  });
  req.on('aborted', () => upstream.destroy());
  if (download) { req.resume(); upstream.end(); } else req.pipe(upstream);
});
reloadTLS(server);
server.listen(8444, '0.0.0.0');
{{- end -}}
