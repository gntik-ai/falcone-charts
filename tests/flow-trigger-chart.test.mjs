import { withPublicMetricsRoute } from './blackbox/fixtures/apisix-private-metrics-snapshot.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { render, run, umbrellaChart, yamlDocuments } from './blackbox/fixtures/blackbox.mjs';

const args = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(name => ['-f', resolve(umbrellaChart, `values/${name}.yaml`)]);
const routeId = '2019-flow-hooks';
const secret = 'in-falcone-flow-trigger-key';
function routes(objects) {
  return yamlDocuments(objects.find(o => o.kind === 'ConfigMap' && o.metadata.name === 'falcone-apisix-standalone').data['apisix.yaml'])[0].routes;
}

test('public webhook route strips identity without gateway trust and preserves every existing route', () => {
  const current = render(umbrellaChart, args);
  const renderedRoutes = routes(current.objects);
  const added = renderedRoutes.filter(r => r.id === routeId);
  assert.equal(added.length, 1);
  const hook = added[0];
  assert.equal(hook.uri, '/v1/flow-hooks/*');
  assert.deepEqual(hook.methods, ['POST']);
  assert.ok(hook.priority > renderedRoutes.find(r => String(r.id) === '5000').priority);
  assert.deepEqual(hook.upstream, renderedRoutes.find(r => r.id === '2017-flows').upstream);
  assert.deepEqual(hook.plugins, { 'proxy-rewrite': { headers: { set: {
    'x-tenant-id': '', 'x-workspace-id': '', 'x-auth-subject': '', 'x-actor-roles': '', 'x-gateway-auth': '',
  } } } });
  // Fingerprint of every pre-#198 route, including /v1/flows/*, in original order.
  const source = run('cat', [resolve(umbrellaChart, 'files/apisix/standalone/apisix.yaml')]);
  const sourceRoutes = yamlDocuments(withPublicMetricsRoute(source.stdout))[0].routes;
  assert.equal(sourceRoutes.filter(r => r.id === '2005-table-delete').length, 1);
  assert.equal(createHash('sha256').update(JSON.stringify(sourceRoutes.filter(r => r.id !== routeId && r.id !== '2005-table-delete'))).digest('hex'), '663e98bdb4126691c7d224b5972bb6f9fa4fdd086b3b96a732322ce76b054ce6');
  assert.equal(routes(render(umbrellaChart).objects).filter(r => r.id === routeId).length, 1);
});

test('staging delivers one encryption key exclusively to the native executor', () => {
  const { objects, text } = render(umbrellaChart, args);
  const externals = objects.filter(o => o.kind === 'ExternalSecret' && o.metadata.name === 'flow-trigger-key');
  assert.equal(externals.length, 1);
  assert.equal(externals[0].spec.target.name, secret);
  assert.deepEqual(externals[0].spec.data, [{ secretKey: 'value', remoteRef: { key: 'alpha/workflow/flow-trigger-key', property: 'value' } }]);
  const consumers = [];
  for (const o of objects) {
    const pod = o.spec?.template?.spec;
    if (!pod) continue;
    for (const c of [...(pod.containers ?? []), ...(pod.initContainers ?? [])]) {
      for (const e of c.env ?? []) if (e.name === 'FLOW_TRIGGER_SECRET_KEY') {
        assert.deepEqual(e, { name: 'FLOW_TRIGGER_SECRET_KEY', valueFrom: { secretKeyRef: { name: secret, key: 'value' } } });
        consumers.push(o.metadata.name);
      }
    }
    if (JSON.stringify(pod).includes(secret)) assert.match(o.metadata.name, /control-plane-executor$/);
  }
  assert.deepEqual(consumers, ['falcone-bbx-control-plane-executor']);
  // The exact-path policy is repeated in initialization and upgrade hooks.
  const policies = [...text.matchAll(/path "secret\/data\/alpha\/workflow\/flow-trigger-key" \{\n\s+capabilities = \["read"\]/g)];
  assert.ok(policies.length > 0);
  for (const o of objects) {
    for (const c of o.spec?.template?.spec?.containers ?? []) {
      for (const script of c.args ?? []) {
        if (script.includes('path "secret/data/alpha/workflow/flow-trigger-key"')) {
          assert.equal(script.split('path "secret/data/alpha/workflow/flow-trigger-key"').length - 1, 1);
        }
      }
    }
  }
  for (const o of objects) if (o.kind === 'Secret') assert.notEqual(o.metadata.name, secret);
  for (const extra of [[], [...args, '--set', 'global.alphaBootstrap.enabled=false', '--set', 'temporal.enabled=true', '--set', 'global.nativeWorkflowWorker.enabled=false', '--set', 'global.functionBuilds.enabled=false', '--set-json', 'global.functionsPools=[]']]) {
    const disabled = render(umbrellaChart, extra);
    assert.doesNotMatch(disabled.text, /FLOW_TRIGGER_SECRET_KEY|in-falcone-flow-trigger-key/);
  }
});
