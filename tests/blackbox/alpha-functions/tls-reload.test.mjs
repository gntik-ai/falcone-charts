import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import {createServer, request} from 'node:https';
import {connect as tlsConnect} from 'node:tls';
import {readFileSync, writeFileSync, mkdtempSync, mkdirSync, symlinkSync, renameSync, rmSync, realpathSync, cpSync, appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import {render, umbrellaChart} from '../fixtures/blackbox.mjs';

// Private test keys stay in memory, including the input to openssl.
function pair() {
  const key = generateKeyPairSync('rsa', {modulusLength: 2048}).privateKey.export({type: 'pkcs8', format: 'pem'});
  // Python supplies an ordinary stdin pipe; Node's child stdin is a socket,
  // which openssl cannot reopen through /dev/stdin on Linux.
  const pipe = `import subprocess, sys
result = subprocess.run(['openssl'] + sys.argv[1:], input=sys.stdin.buffer.read(), stdout=subprocess.PIPE)
sys.stdout.buffer.write(result.stdout)
sys.exit(result.returncode)
`;
  const result = spawnSync('python3', ['-c', pipe, 'req', '-new', '-x509', '-key', '/dev/stdin', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-days', '1'], {input: key, encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  return {key: Buffer.from(key), cert: Buffer.from(result.stdout)};
}
const args = ['staging', 'staging-cluster', 'staging-argocd'].flatMap(n => ['-f', resolve(umbrellaChart, `values/${n}.yaml`)]);
const upload = render(umbrellaChart, args).objects.find(o => o.kind === 'ConfigMap' && o.metadata.name.endsWith('-function-build-upload')).data['relay.mjs'];
const relay = readFileSync(resolve(umbrellaChart, 'files/alpha-functions/relay.mjs'), 'utf8');

for (const [name, source] of [['relay', relay], ['upload listener', upload]]) {
  test(`${name} rotates real TLS through projected symlinks, retaining valid context on failure`, {timeout: 30000}, async t => {
    const a = pair(), b = pair();
    const directory = mkdtempSync(join(tmpdir(), 'relay-tls-'));
    t.after(() => rmSync(directory, {recursive: true, force: true}));
    for (const [name, cert] of [['a', a.cert], ['b', b.cert], ['mismatch', b.cert]]) {
      mkdirSync(join(directory, name));
      writeFileSync(join(directory, name, 'tls.crt'), cert);
    }
    symlinkSync('a', join(directory, '..data'));
    symlinkSync('..data/tls.crt', join(directory, 'tls.crt'));
    const swap = name => { symlinkSync(name, join(directory, '..next')); renameSync(join(directory, '..next'), join(directory, '..data')); };
    // Only the private-key read is supplied from memory; certificate reads and
    // projected-volume symlink swaps use the real filesystem.
    const read = path => {
      if (path === '/settings/settings.json') return '{}';
      if (path.endsWith('tls.key'))
        return realpathSync(join(directory, '..data')).endsWith('/b') ? b.key : a.key;
      return readFileSync(path.replace('/tls/', `${directory}/`));
    };
    let server;
    const executable = source.replace(/^import .*;$/gm, '').replace(/export /g, '')
      .split('if (process.argv[1]')[0];
    runInNewContext(executable + (name === 'relay' ? '\nserve();' : ''), {
      readFileSync: read, setInterval, clearInterval,
      createServer: (options, handler) => {
        server = createServer(options, handler);
        const listen = server.listen.bind(server);
        server.listen = () => listen(0, '127.0.0.1');
        return server;
      },
    });
    await once(server, 'listening');
    t.after(() => server.close());
    const connect = ca => new Promise((resolve, reject) => {
      const req = request({hostname: '127.0.0.1', port: server.address().port, ca, agent: false}, res => {
        res.resume(); res.on('end', resolve);
      });
      req.on('error', reject); req.end();
    });
    await connect(a.cert);
    // Keep an established connection open across rotation, then finish a request.
    const existing = tlsConnect({host: '127.0.0.1', port: server.address().port, ca: a.cert});
    await once(existing, 'secureConnect');
    t.after(() => existing.destroy());
    swap('mismatch');
    await new Promise(r => setTimeout(r, 2300));
    await connect(a.cert);
    await assert.rejects(connect(b.cert));
    // Unreadable certificate also retains A, then a completed B is retried.
    swap('missing');
    await new Promise(r => setTimeout(r, 2300));
    await connect(a.cert);
    swap('b');
    const deadline = Date.now() + 15000;
    while (true) {
      try { await connect(b.cert); break; }
      catch (error) { if (Date.now() >= deadline) throw error; await new Promise(r => setTimeout(r, 200)); }
    }
    await assert.rejects(connect(a.cert));
    let response = '';
    existing.setEncoding('utf8'); existing.on('data', chunk => {response += chunk;});
    existing.write('GET /unrelated HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n');
    await once(existing, 'end');
    assert.match(response, /HTTP\/1.1 404/);
  });
}

test('sync rebuilds trust after CA symlink replacement over real TLS', {timeout: 30000}, async t => {
  const a = pair(), b = pair();
  const directory = mkdtempSync(join(tmpdir(), 'fetch-trust-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  writeFileSync(join(directory, 'a.pem'), a.cert); writeFileSync(join(directory, 'b.pem'), b.cert);
  const ca = join(directory, 'ca.pem'); symlinkSync('a.pem', ca);
  let requests = 0;
  const server = createServer(a, (_req, res) => {
    requests++; res.end(JSON.stringify({generation: requests, components: []}));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => server.close());
  const script = `import importlib.util, sys
from pathlib import Path
spec = importlib.util.spec_from_file_location('fetch', sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
s = m.Synchronizer(sys.argv[2], [], Path(sys.argv[3]), read_token=lambda: 'fixture', ca_file=sys.argv[4])
for line in sys.stdin:
    try:
        s.step()
        print('DONE', flush=True)
    except Exception:
        print('ERROR', flush=True)
`;
  const child = spawn('python3', ['-u', '-c', script, resolve(umbrellaChart, 'files/alpha-functions/fetch.py'),
    `https://127.0.0.1:${server.address().port}`, directory, ca]);
  t.after(() => child.kill());
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  async function step() {
    child.stdin.write('step\n');
    while (true) {
      const {value, done} = await lines.next();
      assert.equal(done, false);
      if (['DONE', 'ERROR'].includes(value)) return value;
    }
  }
  assert.equal(await step(), 'DONE');
  const old = requests;
  server.setSecureContext(b);
  assert.equal(await step(), 'ERROR');
  symlinkSync('b.pem', join(directory, 'next')); renameSync(join(directory, 'next'), ca);
  assert.equal(await step(), 'DONE'); assert.equal(requests, old + 1);
});


test('relay and fetch script edits change alpha and pool pod settings checksums', t => {
  const directory = mkdtempSync(join(tmpdir(), 'tls-chart-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const chart = join(directory, 'chart');
  cpSync(umbrellaChart, chart, {recursive: true});
  const flags = [...args, '--set-json', 'global.functionsPools=[{"name":"rotation","tenantId":"tenant","workspaceId":"workspace"}]'];
  const checksums = () => render(chart, flags).objects
    .filter(o => o.kind === 'Deployment' && /alpha-functions/.test(o.metadata.name))
    .map(o => [o.metadata.name, o.spec.template.metadata.annotations['checksum/settings']]);
  let before = checksums();
  assert.equal(before.length, 2);
  for (const script of ['relay.mjs', 'fetch.py']) {
    appendFileSync(join(chart, 'files/alpha-functions', script), '\n');
    const after = checksums();
    for (let i = 0; i < before.length; i++) {
      assert.equal(after[i][0], before[i][0]);
      assert.ok(before[i][1]); assert.notEqual(after[i][1], before[i][1]);
    }
    before = after;
  }
  const uploadChecksum = () => render(chart, flags).objects
    .find(o => o.kind === 'Deployment' && o.spec.template.spec.containers.some(c => c.name === 'function-build-upload-tls'))
    .spec.template.metadata.annotations['in-falcone.io/function-build-upload-checksum'];
  const previous = uploadChecksum();
  const template = join(chart, 'templates/_function-build-upload.tpl');
  writeFileSync(template, readFileSync(template, 'utf8').replace('{{- end -}}', '// script edit\n{{- end -}}'));
  assert.ok(previous); assert.notEqual(uploadChecksum(), previous);
});
