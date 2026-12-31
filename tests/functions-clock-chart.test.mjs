import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { render, allContainers, umbrellaChart } from './blackbox/fixtures/blackbox.mjs';

const worker = '682acd240806ace76b2bdc13715d4a7f043742b36346856b24f4f02432889af1';
const builder = 'cdea2febae916a12b4b82836ad37464c74ebcf75eb1559f8d2f932dc0978bd60';
const previousWorker = '99a59d3db5505082e470ea1d967bccf64598a98b8d34609758517a05b95cdffd';
const previousBuilder = '7e232f13a1a12658a09d8d44044845a0957f4d600ee91bca8fbf5f3655d283b6';

for (const [profile, values] of Object.entries({ defaults: [], production: ['prod'], staging: ['staging', 'staging-cluster', 'staging-argocd'] })) {
  test(`${profile}: Functions clock images stay confined to staging`, () => {
    const { text, objects } = render(umbrellaChart, values.flatMap(value => ['-f', resolve(umbrellaChart, `values/${value}.yaml`)]));
    if (profile === 'staging') {
      const pools = objects.filter(o => o.kind === 'Deployment' && /alpha-functions(?:-pool-.+)?$/.test(o.metadata.name));
      assert.ok(pools.length > 0);
      for (const pool of pools) {
        assert.equal(pool.spec.template.spec.containers.find(c => c.name === 'worker').image,
          `docker.io/gntik/falcone-serverless-worker@sha256:${worker}`, pool.metadata.name);
      }
      const controlPlane = allContainers(objects).filter(({container}) => container.name === 'control-plane');
      assert.equal(controlPlane.length, 1);
      assert.equal(controlPlane[0].container.env.find(e => e.name === 'FUNCTIONS_BUILDER_IMAGE').value,
        `ghcr.io/gntik-ai/falcone-function-builder@sha256:${builder}`);
      assert.ok(!text.includes(previousWorker));
      assert.ok(!text.includes(previousBuilder));
    } else {
      for (const digest of [worker, builder, previousWorker, previousBuilder]) assert.ok(!text.includes(digest));
    }
  });
}
