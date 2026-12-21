import { readFile } from 'node:fs/promises';
import { X509Certificate } from 'node:crypto';
import { request } from 'node:https';

// Only the public relay certificate goes to the ConfigMap; API authorization stays in memory.
try {
  const pem = await readFile('/tls/tls.crt', 'utf8');
  const namespace = (await readFile('/var/run/secrets/kubernetes.io/serviceaccount/namespace', 'utf8')).trim();
  const token = (await readFile('/var/run/secrets/kubernetes.io/serviceaccount/token', 'utf8')).trim();
  const ca = await readFile('/var/run/secrets/kubernetes.io/serviceaccount/ca.crt');
  const name = 'in-falcone-alpha-functions-identity-ca';
  const config = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name, namespace,
    annotations: { 'argocd.argoproj.io/sync-wave': '3' } },
    data: { 'ca.pem': pem }, binaryData: { 'ca.der': new X509Certificate(pem).raw.toString('base64') } };
  const send = (method, path) => new Promise((resolve, reject) => {
    const req = request({ hostname: process.env.KUBERNETES_SERVICE_HOST, port: process.env.KUBERNETES_SERVICE_PORT_HTTPS || 443,
      ca, method, path, headers: { authorization: `Bearer ${token}`, 'content-type': method === 'PATCH' ? 'application/merge-patch+json' : 'application/json' }, timeout: 15000 }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('timeout', () => req.destroy()); req.on('error', reject); req.end(JSON.stringify(config));
  });
  const path = `/api/v1/namespaces/${namespace}/configmaps`;
  const status = await send('POST', path);
  if (status === 409) {
    // Merge the public projection on every sync without replacing unrelated metadata.
    if (await send('PATCH', `${path}/${name}`) !== 200) throw new Error();
  } else if (status !== 201) throw new Error();
} catch { console.error('alpha public identity CA publication refused'); process.exitCode = 1; }
