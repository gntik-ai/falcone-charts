// Forward the image's seed/run CLI to its exported main. Only Kubernetes
// ConfigMap creation is adapted, so Argo can display and retain the evidence.
import https from 'node:https';
import {readFile} from 'node:fs/promises';
export function managedApi(api, application, send) {
  return {
    ...api,
    createConfigMap: (name, data, immutable = false) => send('POST', `/api/v1/namespaces/${encodeURIComponent(api.namespace)}/configmaps`, {
      apiVersion:'v1', kind:'ConfigMap', immutable, data,
      metadata: {
        name, namespace:api.namespace,
        labels: {'app.kubernetes.io/instance':application},
        annotations: {
          'argocd.argoproj.io/tracking-id':`${application}:/ConfigMap:${api.namespace}/${name}`,
          'argocd.argoproj.io/sync-options':'Prune=false,Delete=false',
          'argocd.argoproj.io/compare-options':'IgnoreExtraneous',
        },
      },
    }),
  };
}
async function sender(env) {
  const root = '/var/run/secrets/kubernetes.io/serviceaccount';
  const [token, ca] = await Promise.all([readFile(`${root}/token`,'utf8'),readFile(`${root}/ca.crt`)]);
  return (method, path, body) => new Promise((resolve, reject) => {
    const bytes = Buffer.from(JSON.stringify(body));
    const fail = () => reject(new Error('ALPHA_PROOF_CONFIGMAP_CREATE_FAILED'));
    const request = https.request({
      hostname:env.KUBERNETES_SERVICE_HOST, port:env.KUBERNETES_SERVICE_PORT_HTTPS ?? '443',
      ca, method, path, timeout:30000,
      headers: {authorization:`Bearer ${token.trim()}`, 'content-type':'application/json', 'content-length':bytes.length},
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', fail);
      response.on('end', () => {
        if (response.statusCode !== 201) return fail();
        try {resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));} catch {fail();}
      });
    });
    request.on('timeout', () => request.destroy());
    request.on('error', fail);
    request.end(bytes);
  });
}
export async function launch(argv, env = process.env, {runner, api, send} = {}) {
  let kube;
  try {
    runner ??= (await import('/repo/scripts/alpha-proof.mjs')).main;
    api ??= await (await import('/repo/apps/control-plane/kubernetes-api.mjs')).createKubernetesApi(env);
    send ??= await sender(env);
    kube = managedApi(api, env.FALCONE_PROOF_ARGO_APPLICATION, send);
  } catch {
    // Adapter setup errors can contain private paths or transport details.
    throw new Error('ALPHA_PROOF_COMMAND_FAILED');
  }
  return runner(argv, env, {createKubernetesApi:async () => kube});
}
export async function cli(argv, env = process.env, dependencies, stderr = process.stderr) {
  try {
    await launch(argv, env, dependencies);
    return 0;
  } catch (error) {
    // Upstream main sanitizes its failures to public diagnostics; preserve them.
    stderr.write(`${error.message}\n`);
    return 1;
  }
}
if (process.argv[1]?.endsWith('/runner.mjs')) process.exitCode = await cli(process.argv.slice(2));
