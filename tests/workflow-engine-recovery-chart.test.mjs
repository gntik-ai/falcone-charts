import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { render, umbrellaChart, allContainers } from './blackbox/fixtures/blackbox.mjs';

const current = 'a4f7f1ef4d946822e4acd5549a6251dc73de3e070e0d6332b5cbfcfe6c12b4b9';
const previous = 'acf225f08b67ea161df43e75d1f7610f19364a5fc5b88c3cc5e63f0b074d367c';
const job = 'in-falcone-alpha-workflow-migrate-b6f6b1d5c810';
const previousJob = 'in-falcone-alpha-workflow-migrate-fbc5be1bf757';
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
    assert.equal(objects.some(o => /alpha-workflow|native-workflow-worker/.test(o.metadata?.name)), false);
    assert.equal(allContainers(objects).some(c => c.container.image === engineImage), false);
  }
});

test('RC2 documentation records provenance, features and the guarded rollback', () => {
  for (const file of ['docs/alpha-workflow.md', 'docs/rc1-rolling-updates.md', 'RELEASE-NOTES-0.4.20.md']) {
    const docs = readFileSync(resolve(umbrellaChart, file), 'utf8');
    for (const value of [current, previous, job, previousJob, '53241692477', 'git-b6f6b1d5c810', '#490', '#491', '011', 'workflow_metrics_totals()', '9464', 'FalconeScrapeTargetDown', 'onError', 'ask', 'format', 'index', '#483', '#485', '#487']) {
      assert.ok(docs.includes(value), `${file}: ${value}`);
    }
    assert.match(docs, /Migration 011 stays in/);
    if (file === 'docs/alpha-workflow.md') {
      assert.doesNotMatch(docs, /adds no migration beyond/);
      assert.doesNotMatch(docs, /at version 010 it has nothing to apply/);
      assert.match(docs, /at version 010 it applies exactly migration 011/);
      assert.match(docs, /nothing to\s+apply only once the database is at version 011/);
    } else {
      // Preserve the guarded rollback for the historical #224 rollout.
      assert.match(docs, /no published flow may use `onError`/);
      assert.match(docs, /no open run of/);
    }
  }
});
