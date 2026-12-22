import assert from 'node:assert/strict';
import test from 'node:test';
import {authenticate} from '../charts/in-falcone/files/alpha-proof/auth.mjs';

function fixture(request) {
  let elapsed = 0, calls = 0;
  const waits = [], writes = [];
  return {
    waits, writes,
    get calls() { return calls; },
    dependencies: {
      env: {ALPHA_PROOF_BAO_URL:'https://bao'},
      read: async () => 'synthetic-jwt',
      write: async (...args) => { writes.push(args); },
      now: () => elapsed,
      sleep: async ms => { waits.push(ms); elapsed += ms; },
      request: async (...args) => { calls++; return request(...args); },
    },
    advance: ms => { elapsed += ms; },
  };
}
const success = () => ({ok:true, json:async () => ({auth:{client_token:'synthetic-token'}})});
const failed = {message:'ALPHA_PROOF_BAO_AUTH_FAILED'};

for (const status of ['transport', 503, 429]) {
  test(`login succeeds after retryable ${status} failures and writes once`, async () => {
    let attempts = 0;
    const f = fixture(() => {
      if (++attempts > (status === 'transport' ? 2 : 1)) return success();
      if (status === 'transport') throw new Error('private upstream detail');
      return {ok:false, status};
    });
    await authenticate(f.dependencies);
    assert.deepEqual(f.waits, status === 'transport' ? [1000,2000] : [1000]);
    assert.deepEqual(f.writes, [['/auth/token','synthetic-token',{mode:0o400,flag:'wx'}]]);
  });
}

for (const status of [400,401,403,404,408,422,499]) {
  test(`HTTP ${status} fails immediately with a sanitized error`, async () => {
    const f = fixture(() => ({ok:false,status,json:async () => { throw new Error('private detail'); }}));
    await assert.rejects(authenticate(f.dependencies), failed);
    assert.equal(f.calls, 1);
    assert.deepEqual(f.waits, []);
    assert.deepEqual(f.writes, []);
  });
}

for (const status of ['transport',503,429]) {
  test(`persistent ${status} failures stop at the 120 second budget`, async () => {
    const f = fixture(() => {
      if (status === 'transport') throw new Error('private detail');
      return {ok:false,status};
    });
    await assert.rejects(authenticate(f.dependencies), failed);
    assert.deepEqual(f.waits.slice(0,6), [1000,2000,4000,8000,15000,15000]);
    assert.equal(f.waits.reduce((sum,ms) => sum + ms, 0), 120000);
    assert.equal(f.calls, f.waits.length);
    assert.deepEqual(f.writes, []);
  });
}

test('request time counts toward the budget', async () => {
  const f = fixture(() => { f.advance(f.calls === 4 ? 23000 : 30000); throw new Error('private detail'); });
  await assert.rejects(authenticate(f.dependencies), failed);
  assert.equal(f.calls, 4);
  assert.deepEqual(f.waits, [1000,2000,4000]);
  assert.deepEqual(f.writes, []);
});

test('invalid successful responses and write failures are not retried', async () => {
  const f = fixture(() => ({ok:true,json:async () => ({})}));
  await assert.rejects(authenticate(f.dependencies), failed);
  assert.equal(f.calls, 1);
  assert.deepEqual(f.writes, []);
  const g = fixture(success);
  g.dependencies.write = async () => { throw new Error('private detail'); };
  await assert.rejects(authenticate(g.dependencies), failed);
  assert.equal(g.calls, 1);
  assert.deepEqual(g.waits, []);
});
