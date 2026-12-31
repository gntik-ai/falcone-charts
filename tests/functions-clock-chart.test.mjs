import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { render, allContainers, umbrellaChart } from './blackbox/fixtures/blackbox.mjs';

const worker = '7abf37d46a5b6bb6280769f91b9ef7275fba3802f037427d7ad8fe812780754d';
const builder = '63c2ef2f9ee4f6efe2f3da5885b53372a513ab02c5aa5ee725b3230a8948cffa';
const previousWorker = '682acd240806ace76b2bdc13715d4a7f043742b36346856b24f4f02432889af1';
const previousBuilder = 'cdea2febae916a12b4b82836ad37464c74ebcf75eb1559f8d2f932dc0978bd60';

for (const [profile, values] of Object.entries({ defaults: [], production: ['prod'], staging: ['staging', 'staging-cluster', 'staging-argocd'] })) {
  test(`${profile}: Functions HTTPS and secrets images stay confined to staging`, () => {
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
