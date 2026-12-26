import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { render, umbrellaChart, sha256 } from './blackbox/fixtures/blackbox.mjs';

test('data role reconciliation precedes the native role job and hashes all SQL inputs', () => {
  const { objects, text } = render(umbrellaChart, ['-f', resolve(umbrellaChart, 'values/staging.yaml'), '-f', resolve(umbrellaChart, 'values/staging-cluster.yaml'), '-f', resolve(umbrellaChart, 'values/staging-argocd.yaml')]);
  const job = objects.find(o => o.kind === 'Job' && o.metadata.labels?.['in-falcone.io/component'] === 'workspace-data-roles');
  const native = objects.find(o => o.kind === 'Job' && o.metadata.name.startsWith('in-falcone-native-workflow-worker-role-'));
  assert.ok(Number(job.metadata.annotations['argocd.argoproj.io/sync-wave']) < Number(native.metadata.annotations['argocd.argoproj.io/sync-wave']));
  const files = ['files/workspace-data-roles.sql', 'bootstrap/migrations/20260616-007-revoke-data-role-control-table-grants.sql', 'bootstrap/migrations/20260930-008-flow-audit-outbox-grants.sql'];
  const sql = files.map(f => readFileSync(resolve(umbrellaChart, f), 'utf8')).join('');
  const jobDocument = text.split('\n---').find(document => document.includes(`name: ${job.metadata.name}\n`));
  const jobSpec = jobDocument.slice(jobDocument.indexOf('spec:\n')).trimEnd();
  assert.ok(job.metadata.name.includes(sha256(jobSpec + sql).slice(0, 10)));
  const container = job.spec.template.spec.containers[0];
  assert.equal(container.env.find(e => e.name === 'PGUSER').value, 'postgres');
  const nativeSql = readFileSync(resolve(umbrellaChart, 'files/native-workflow-worker/role.sql'), 'utf8');
  assert.match(nativeSql, /GRANT falcone_service TO falcone_native_worker;/);
  const nativeDocument = text.split('\n---').find(document => document.includes(`name: ${native.metadata.name}\n`));
  const nativeSpec = nativeDocument.slice(nativeDocument.indexOf('spec:\n')).trimEnd();
  assert.ok(native.metadata.name.includes(sha256(nativeSpec + nativeSql).slice(0, 10)));
});

test('data role Job name changes with its pod template', () => {
  const args = ['-f', resolve(umbrellaChart, 'values/staging.yaml')];
  const job = extra => render(umbrellaChart, [...args, ...extra]).objects.find(o =>
    o.kind === 'Job' && o.metadata.labels?.['in-falcone.io/component'] === 'workspace-data-roles');
  const original = job([]);
  const changed = job(['--set', 'global.webhookDatabase.bootstrapImage.tag=another-tag']);
  assert.notEqual(original.spec.template.spec.containers[0].image, changed.spec.template.spec.containers[0].image);
  assert.notEqual(original.metadata.name, changed.metadata.name);
});
