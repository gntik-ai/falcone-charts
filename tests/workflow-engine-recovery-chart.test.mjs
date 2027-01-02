import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { render, umbrellaChart, allContainers } from './blackbox/fixtures/blackbox.mjs';

const current = 'ad2b45eebf696f6ade8f0767540282a4f0522ec28c20c7f75c25ddedc562dfa1';
const previous = 'a4f7f1ef4d946822e4acd5549a6251dc73de3e070e0d6332b5cbfcfe6c12b4b9';
const job = 'in-falcone-alpha-workflow-migrate-0d48a35a57b2';
const previousJob = 'in-falcone-alpha-workflow-migrate-b6f6b1d5c810';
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
    for (const value of [current, previous, job, previousJob, '53293161851', 'git-0d48a35a57b2', '#493', '#495', '#496', '#490', '#491', '011', 'workflow_metrics_totals()', '9464', 'FalconeScrapeTargetDown', 'onError', 'ask', 'format', 'index', '#483', '#485', '#487']) {
      assert.ok(docs.includes(value), `${file}: ${value}`);
    }
    assert.match(docs, /Migration 011 stays in/);
    assert.match(docs, /This engine brings no new migration; the database stays at 011/);
    assert.match(docs, /runs using a form, a reminder or a continuation end/);
    assert.match(docs, /older\s+engine does not know them/);
    assert.match(docs, /Flows without them are not affected/);
    assert.doesNotMatch(docs, /This (?:engine upgrade|version) adds (?:one )?migration/);
    assert.doesNotMatch(docs, /at version 010 it applies exactly migration 011/);
    if (file === 'docs/alpha-workflow.md') {
      assert.match(docs, /has nothing new to apply/);
    } else {
      // Preserve the guarded rollback for the historical #224 rollout.
      assert.match(docs, /no published flow may use `onError`/);
      assert.match(docs, /no open run of/);
    }
  }
});
