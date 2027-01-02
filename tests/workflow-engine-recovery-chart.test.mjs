import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { render, umbrellaChart, allContainers } from './blackbox/fixtures/blackbox.mjs';

const current = 'acf225f08b67ea161df43e75d1f7610f19364a5fc5b88c3cc5e63f0b074d367c';
const previous = '767b19f0a68640b171e2f3adaea4c68187e57d14fc469e3ceebfb070376390f3';
const job = 'in-falcone-alpha-workflow-migrate-fbc5be1bf757';
const previousJob = 'in-falcone-alpha-workflow-migrate-ff8da1c08e30';
const engineImage = `ghcr.io/gntik-ai/falcone-workflow-alpha-engine@sha256:${current}`;

test('RC2 staging pins every engine and migration container and creates exactly one new Job', () => {
  const args = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(value =>
    ['-f', resolve(umbrellaChart, `values/${value}.yaml`)]);
  const { objects } = render(umbrellaChart, args);
  const jobs = objects.filter(o => o.kind === 'Job' && o.metadata.name.startsWith('in-falcone-alpha-workflow-migrate-'));
  assert.deepEqual(jobs.map(o => o.metadata.name), [job]);
  const engine = objects.find(o => o.kind === 'Deployment' && o.metadata.name === 'falcone-bbx-alpha-workflow-engine');
  assert.ok(engine);
  const containers = allContainers(objects);
  const expected = new Map([
    [engine, ['wait-for-proof-ids', 'native-worker-trust', 'tls-terminator', 'engine']],
    [jobs[0], ['postgres-roles', 'migrate']],
  ]);
  for (const [object, names] of expected) {
    const selected = containers.filter(c => c.object === object);
    assert.deepEqual(selected.map(c => c.container.name).sort(), names.sort());
    for (const { container } of selected) assert.equal(container.image, engineImage);
  }
  for (const { object, container } of containers) {
    if (container.image === engineImage) assert.ok(expected.has(object));
    assert.ok(!container.image.includes(previous));
  }
});

test('default and production renders contain no workflow resources', () => {
  for (const args of [[], ['-f', resolve(umbrellaChart, 'values/prod.yaml')]]) {
    const { objects } = render(umbrellaChart, args);
    assert.equal(objects.some(o => /alpha-workflow/.test(o.metadata?.name)), false);
    assert.equal(allContainers(objects).some(c => c.container.image === engineImage), false);
  }
});

test('RC2 documentation records provenance, features and the guarded rollback', () => {
  for (const file of ['docs/alpha-workflow.md', 'docs/rc1-rolling-updates.md', 'RELEASE-NOTES-0.4.20.md']) {
    const docs = readFileSync(resolve(umbrellaChart, file), 'utf8');
    for (const value of [current, previous, job, previousJob, '53224231962', 'onError', 'ask', 'format', 'index', '#483', '#485', '#487']) {
      assert.ok(docs.includes(value), `${file}: ${value}`);
    }
    assert.match(docs, /no published flow may use `onError`/);
    assert.match(docs, /no open run of/);
  }
});
