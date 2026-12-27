import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { artifactDigest, configuration } from '../../../charts/in-falcone/files/alpha-functions/configure.mjs';
import { poolConfiguration } from '../../../charts/in-falcone/files/alpha-functions-pools/configure.mjs';

test('Beta workspace Functions pool allows four concurrent calls while alpha stays at one', () => {
  const ids = {
    tenantId: 'tenant', workspaceId: 'workspace', functions: [],
    pool: { name: 'beta', profile: 'falcone-staging-python-pool-beta' },
  };
  const settings = {
    namespace: 'falcone-staging', controlPlane: 'https://control-plane.invalid',
    issuer: 'https://identity.invalid', jwksEndpoint: 'https://identity.invalid/certs',
    audiences: { worker: 'urn:worker' }, signingBuilder: 'test-builder',
  };
  // Configuration generation is local; these endpoints are never contacted.
  const publicPem = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' });
  const alpha = configuration({
    ...ids, functions: [{ functionId: 'none', artifactDigest }],
  }, settings, publicPem);
  const pool = poolConfiguration(ids, settings, publicPem);
  const concurrencyLines = worker => worker.split('\n').filter(line => /^\s*concurrency\s*=/.test(line));

  assert.deepEqual(concurrencyLines(alpha.worker), ['concurrency = 1'],
    'the alpha worker must retain its single-call concurrency');
  assert.deepEqual(concurrencyLines(pool.worker), ['concurrency = 4'],
    'the Beta workspace Functions worker must allow four calls at once instead of refusing overlapping calls');
});

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { request, Agent } from 'node:https';
import { pathToFileURL } from 'node:url';
import { render, umbrellaChart } from '../fixtures/blackbox.mjs';

// Feed private test keys through stdin only.
function certificate() {
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const result = spawnSync('python3', ['-c', `import subprocess,sys
r=subprocess.run(['openssl','req','-new','-x509','-key','/dev/stdin','-subj','/CN=localhost','-days','1'],input=sys.stdin.buffer.read(),stdout=subprocess.PIPE)
sys.stdout.buffer.write(r.stdout)
sys.exit(r.returncode)`], { input: key, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return { key, cert: result.stdout };
}

async function start(t, script, tls, port = 1) {
  const file = resolve(umbrellaChart, 'files', script);
  let source = readFileSync(file, 'utf8');
  if (tls) {
    source = source.replace('port: 8080,', `port: ${port},`).replace(/import \{ ([^}]+) \} from 'node:fs';/, (_line, names) =>
      `import { ${names.replace(/readFileSync,?\s*/, '')} } from 'node:fs';\nconst readFileSync = p => p.endsWith('tls.key') ? fixture.key : p.endsWith('tls.crt') ? fixture.cert : JSON.stringify({controlPlane:'http://127.0.0.1:${port}'});`)
      .replace('.listen(8443)', '.listen(0, "127.0.0.1", () => console.log(server.address().port))')
      .replace("server.listen(8443, '127.0.0.1')", "server.listen(0, '127.0.0.1', () => console.log(server.address().port))");
  } else {
    source = source.replace("import { readFile, writeFile, rename, unlink } from 'node:fs/promises';",
      "const readFile = async () => { throw new Error('fixture unavailable'); }; const writeFile = readFile, rename = readFile, unlink = readFile;");
    source += '\nsetImmediate(() => console.log("ready"));';
  }
  const bootstrap = `import {readFileSync as input} from 'node:fs';
const fixture = JSON.parse(input(0, 'utf8'));
process.argv.splice(1, 0, ${JSON.stringify(file)});
${source.replaceAll('import.meta.url', JSON.stringify(pathToFileURL(file).href))}`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', bootstrap, '--', '--refresh']);
  t.after(() => child.kill('SIGKILL'));
  child.stdin.end(JSON.stringify(tls || {}));
  let errors = ''; child.stderr.on('data', data => errors += data);
  const ready = await Promise.race([
    once(child.stdout, 'data').then(([data]) => String(data).trim()),
    once(child, 'exit').then(([code]) => { throw new Error(`child exited ${code}: ${errors}`); }),
  ]);
  return { child, port: Number(ready) };
}
async function terminate(child) {
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  assert.deepEqual(await exited, [0, null]);
}
for (const script of ['alpha-workflow/tls-terminator.mjs', 'alpha-functions/relay.mjs', 'alpha-workflow/refresh.mjs', 'alpha-functions/token.mjs']) {
  test(`${script} exits successfully within one second when idle`, { timeout: 10000 }, async t => {
    const tls = /relay|terminator/.test(script) ? certificate() : null;
    const { child, port } = await start(t, script, tls, 1);
    if (tls) {
      const agent = new Agent({ keepAlive: true, rejectUnauthorized: false });
      t.after(() => agent.destroy());
      await new Promise((done, reject) => {
        const req = request({ host: '127.0.0.1', port, path: '/unrelated', agent }, res => { res.resume(); res.on('end', done); });
        req.on('error', reject); req.end();
      });
    }
    const begin = Date.now(); await terminate(child);
    assert.ok(Date.now() - begin < 1000);
  });
}

test('terminator finishes an active request before exiting', { timeout: 10000 }, async t => {
  let finish;
  const upstream = createServer((_req, res) => { finish = () => res.end('completed'); });
  upstream.listen(0, '127.0.0.1'); await once(upstream, 'listening');
  t.after(() => upstream.close());
  const { child, port } = await start(t, 'alpha-workflow/tls-terminator.mjs', certificate(), upstream.address().port);
  const response = new Promise((done, reject) => {
    const req = request({ host: '127.0.0.1', port, rejectUnauthorized: false, agent: false }, res => {
      let body = ''; res.on('data', data => body += data); res.on('end', () => done(body));
    }); req.on('error', reject); req.end();
  });
  while (!finish) await new Promise(r => setTimeout(r, 10));
  const exited = once(child, 'exit'); child.kill('SIGTERM');
  await new Promise(r => setTimeout(r, 100));
  assert.equal(child.exitCode, null);
  finish(); assert.equal(await response, 'completed');
  assert.deepEqual(await exited, [0, null]);
});

test('pool memory covers four maximum-sized calls', () => {
  const objects = render(umbrellaChart, ['-f', resolve(umbrellaChart, 'values/staging.yaml'), '--set-json',
    'global.functionsPools=[{"name":"beta","tenantId":"tenant","workspaceId":"workspace"}]']).objects;
  const worker = objects.filter(o => o.kind === 'Deployment' && /alpha-functions-pool/.test(o.metadata.name))
    .flatMap(o => o.spec.template.spec.containers).find(c => c.name === 'worker');
  assert.ok(worker);
  const maxMemory = Number(/max_memory_bytes = (\d+)/.exec(readFileSync(resolve(umbrellaChart, 'files/alpha-functions/configure.mjs'), 'utf8'))[1]);
  const quantity = worker.resources.limits.memory;
  const bytes = parseFloat(quantity) * ({ Gi: 2 ** 30, Mi: 2 ** 20 }[quantity.replace(/[\d.]/g, '')] || 1);
  assert.ok(bytes >= 4 * maxMemory);
  assert.equal(worker.resources.requests.memory, '1Gi');
});

test('pool refuses a base configuration without the expected concurrency', async t => {
  const directory = mkdtempSync(resolve('.pool-concurrency-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of ['alpha-functions', 'alpha-functions-pools']) mkdirSync(join(directory, name));
  writeFileSync(join(directory, 'alpha-functions/configure.mjs'), readFileSync(resolve(umbrellaChart, 'files/alpha-functions/configure.mjs'), 'utf8').replace('concurrency = 1', 'concurrency = 2'));
  writeFileSync(join(directory, 'alpha-functions-pools/configure.mjs'), readFileSync(resolve(umbrellaChart, 'files/alpha-functions-pools/configure.mjs')));
  const { poolConfiguration: changed } = await import(pathToFileURL(join(directory, 'alpha-functions-pools/configure.mjs')));
  const publicPem = generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' });
  assert.throws(() => changed({ tenantId: 'tenant', workspaceId: 'workspace', functions: [], pool: { profile: 'beta' } }, {
    namespace: 'test', controlPlane: 'https://control.invalid', issuer: 'https://identity.invalid',
    jwksEndpoint: 'https://identity.invalid/certs', audiences: { worker: 'urn:worker' }, signingBuilder: 'test',
  }, publicPem), /concurrency not found/);
});

for (const sync of [true, false]) {
  test(`fetch SIGTERM exits ${sync ? 'successfully during sync' : 'unsuccessfully during init'}`, { timeout: 5000 }, async t => {
    const bootstrap = `import importlib.util,sys,time,os
from pathlib import Path
spec=importlib.util.spec_from_file_location('fetch',sys.argv[1])
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
Path.read_text=lambda self: '[]'
m.reset_directory=lambda *args: None
def wait(*args):
    print('ready',flush=True)
    time.sleep(60)
m.sync_forever=wait
m.fetch_all=wait
os.environ['FALCONE_FETCH_ENDPOINT']='https://localhost'
sys.argv=['fetch.py']+sys.argv[2:]
m.main()`;
    const child = spawn('python3', ['-u', '-c', bootstrap, resolve(umbrellaChart, 'files/alpha-functions/fetch.py'), ...(sync ? ['--sync'] : [])]);
    t.after(() => child.kill('SIGKILL'));
    await once(child.stdout, 'data');
    const exited = once(child, 'exit'); const begin = Date.now(); child.kill('SIGTERM');
    assert.deepEqual(await exited, [sync ? 0 : 1, null]);
    assert.ok(Date.now() - begin < 1000);
  });
}
