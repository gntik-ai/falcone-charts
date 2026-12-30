import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { render, sha256, umbrellaChart } from './blackbox/fixtures/blackbox.mjs';

// Full rendered bytes from main 240c22af793a0813f1aa6ec67e9e9ceca5917745 before #210.
const baseline = JSON.parse(readFileSync(new URL('./fixtures/rc1-clock-render.json', import.meta.url)));
const worker = '682acd240806ace76b2bdc13715d4a7f043742b36346856b24f4f02432889af1';
const builder = 'cdea2febae916a12b4b82836ad37464c74ebcf75eb1559f8d2f932dc0978bd60';
const previousWorker = '99a59d3db5505082e470ea1d967bccf64598a98b8d34609758517a05b95cdffd';
const previousBuilder = '7e232f13a1a12658a09d8d44044845a0957f4d600ee91bca8fbf5f3655d283b6';

for (const [profile, values] of Object.entries({ defaults: [], production: ['prod'], staging: ['staging', 'staging-cluster', 'staging-argocd'] })) {
  test(`${profile}: full rendered bytes change only in the staging worker and builder digests`, () => {
    const { text } = render(umbrellaChart, values.flatMap(value => ['-f', resolve(umbrellaChart, `values/${value}.yaml`)]));
    let normalized = text;
    if (profile === 'staging') {
      assert.ok(text.includes(`docker.io/gntik/falcone-serverless-worker@sha256:${worker}`));
      assert.ok(text.includes(`ghcr.io/gntik-ai/falcone-function-builder@sha256:${builder}`));
      assert.ok(!text.includes(previousWorker));
      assert.ok(!text.includes(previousBuilder));
      normalized = text.replaceAll(worker, previousWorker).replaceAll(builder, previousBuilder);
    }
    // Covers the alpha Deployment, scripts and worker.toml source, legacy worker,
    // workflow engine and every other resource, without refreshing their baseline.
    assert.equal(sha256(normalized), baseline[profile]);
  });
}
