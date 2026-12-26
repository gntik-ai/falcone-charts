import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { render, umbrellaChart } from './blackbox/fixtures/blackbox.mjs';

test('staging provisions falcone_service and falcone_anon before workspace table grants, even without the native worker', () => {
  const values = ['staging', 'staging-cluster', 'staging-argocd']
    .flatMap(name => ['-f', resolve(umbrellaChart, `values/${name}.yaml`)]);

  // A fresh staging sync must supply the roles needed by the table-creation
  // GRANT USAGE ON SCHEMA public TO falcone_service, falcone_anon. Conditional
  // grants in migrations 007/008 and the native role script cannot create them.
  // Inspect rendered executable payloads, rather than contacting staging or
  // accepting a mention of the role in a comment as evidence of provisioning.
  const missing = [];
  for (const workerEnabled of [true, false]) {
    const { objects } = render(umbrellaChart, [
      ...values, '--set', `global.nativeWorkflowWorker.enabled=${workerEnabled}`,
    ]);
    const payloads = objects.flatMap(object => {
      if (object.kind === 'ConfigMap') return Object.values(object.data ?? {});
      if (object.kind !== 'Job') return [];
      const pod = object.spec.template.spec;
      return [...(pod.initContainers ?? []), ...(pod.containers ?? [])]
        .flatMap(container => [...(container.command ?? []), ...(container.args ?? [])]);
    }).map(payload => payload.replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*(?:--|#).*$/gm, '')).join('\n');

    for (const role of ['falcone_service', 'falcone_anon']) {
      if (!new RegExp(`\\bCREATE\\s+(?:ROLE|USER)\\s+"?${role}"?\\b`, 'i').test(payloads)) {
        missing.push(`${role} (native worker enabled=${workerEnabled})`);
      }
    }
  }
  assert.deepEqual(missing, [],
    'Staging must create both PostgreSQL data roles on a fresh sync; otherwise workspace table creation fails with role "falcone_service" does not exist. Missing CREATE ROLE payloads');
});
