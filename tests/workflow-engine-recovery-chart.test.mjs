import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { render, umbrellaChart } from './blackbox/fixtures/blackbox.mjs';

const current = '767b19f0a68640b171e2f3adaea4c68187e57d14fc469e3ceebfb070376390f3';
const previous = 'd6a014f265bd4ccbf07594b38be3433aa65a8e653b09e2aa2a7766a9b481463a';
const job = 'in-falcone-alpha-workflow-migrate-ff8da1c08e30';
const previousJob = 'in-falcone-alpha-workflow-migrate-c12f4ac88e43';

test('engine recovery changes only the staging engine image and migration image/name', () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'engine-recovery-'));
  try {
    const beforeChart = resolve(directory, 'in-falcone');
    cpSync(umbrellaChart, beforeChart, { recursive: true });
    for (const file of ['templates/_alpha-workflow.tpl', 'templates/alpha-workflow.yaml']) {
      const path = resolve(beforeChart, file);
      writeFileSync(path, readFileSync(path, 'utf8').replaceAll(current, previous).replaceAll(job, previousJob));
    }
    for (const values of [[], ['prod'], ['staging', 'staging-cluster', 'staging-argocd']]) {
      const args = values.flatMap(value => ['-f', resolve(umbrellaChart, `values/${value}.yaml`)]);
      const before = render(beforeChart, args);
      const after = render(umbrellaChart, args);
      if (!values.includes('staging')) {
        assert.equal(after.text, before.text);
        assert.ok(!after.text.includes(current));
        continue;
      }
      const changed = [];
      assert.equal(after.objects.length, before.objects.length);
      for (let i = 0; i < after.objects.length; i++) {
        const object = after.objects[i];
        if (JSON.stringify(object) === JSON.stringify(before.objects[i])) continue;
        changed.push(`${object.kind}/${object.metadata.name}`);
        assert.deepEqual(JSON.parse(JSON.stringify(object).replaceAll(current, previous).replaceAll(job, previousJob)), before.objects[i]);
      }
      assert.deepEqual(changed.sort(), ['Deployment/falcone-bbx-alpha-workflow-engine', `Job/${job}`]);
      assert.equal(after.text.replaceAll(current, previous).replaceAll(job, previousJob), before.text);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('engine recovery documentation records the pin, migration name and rollback', () => {
  for (const file of ['alpha-workflow.md', 'rc1-rolling-updates.md']) {
    const docs = readFileSync(resolve(umbrellaChart, 'docs', file), 'utf8');
    for (const value of [current, previous, job, previousJob, '52851257392']) {
      assert.ok(docs.includes(value), `${file}: ${value}`);
    }
  }
});
