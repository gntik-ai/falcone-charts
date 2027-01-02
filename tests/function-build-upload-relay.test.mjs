import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createServer, request} from 'node:http';
import {once} from 'node:events';
import {connect} from 'node:net';
import {Transform} from 'node:stream';
import {runInNewContext} from 'node:vm';
import test from 'node:test';

const source = readFileSync(new URL('../charts/in-falcone/templates/_function-build-upload.tpl', import.meta.url), 'utf8')
  .split('\n').slice(1, -2).join('\n').replace(/^import .*;$/gm, '');
const base = '/v1/internal/function-builds/build-id';
const path = `${base}/packages/${'a'.repeat(64)}`;

async function fixture(t, handler) {
  const logs = [], deadlines = [], streams = [];
  const upstream = createServer(handler);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const upstreamPort = upstream.address().port;
  let relay;
  runInNewContext(source, {
    Transform: class extends Transform { constructor(options) { super(options); streams.push(this); } },
    console: {log: line => logs.push(line)},
    setTimeout: (callback, ms) => { assert.equal(ms, 60000); const timer = setTimeout(callback, ms); deadlines.push(callback); return timer; },
    clearTimeout, setInterval: () => ({unref() {}}), clearInterval() {},
    readFileSync: () => 'placeholder',
    createServer: (_tls, handler) => {
      relay = createServer(handler);
      return {on() {}, listen: (port, host) => {
        assert.equal(port, 8444); assert.equal(host, '0.0.0.0');
        relay.listen(0, '127.0.0.1');
      }};
    },
    request: (options, callback) => {
      assert.equal(options.hostname, '127.0.0.1');
      assert.equal(options.port, 8080);
      assert.equal(options.timeout, 60000);
      return request({...options, port: upstreamPort}, callback);
    },
  });
  await once(relay, 'listening');
  t.after(() => { relay.closeAllConnections(); relay.close(); upstream.closeAllConnections(); upstream.close(); });
  function send(url = path, method = 'GET', body, headers = {}) {
    return new Promise(resolve => {
      const req = request({hostname: '127.0.0.1', port: relay.address().port, path: url, method, headers}, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', () => {});
        res.on('close', () => resolve({status: res.statusCode, headers: res.headers, complete: res.complete, body: Buffer.concat(chunks)}));
      });
      req.on('error', () => resolve({complete: false}));
      req.end(body);
    });
  }
  return {send, logs, deadlines, streams, relay, upstream};
}

test('package reads preserve bytes and token across repeats and result upload; logs omit secrets', async t => {
  let calls = 0;
  const bytes = Buffer.from([0, 255, 13, 10, 123]);
  // Generate a credential-shaped test value only in memory.
  const authorization = `Bearer ${Math.random()}`;
  const f = await fixture(t, async (req, res) => {
    calls++;
    assert.equal(req.url, req.method === 'POST' ? `${base}/result` : path);
    assert.equal(req.headers.authorization, authorization);
    let body = '';
    for await (const chunk of req) body += chunk;
    assert.equal(body, req.method === 'POST' ? 'result' : '');
    res.writeHead(200, {'content-type': 'application/octet-stream', 'content-length': bytes.length, 'x-private': 'hidden', 'set-cookie': 'hidden'});
    res.end(bytes);
  });
  for (const [url, method, body] of [[path, 'GET'], [path, 'GET'], [`${base}/result`, 'POST', 'result']]) {
    const result = await f.send(url, method, body, {authorization});
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, bytes);
    assert.equal(result.headers['x-private'], undefined);
    assert.equal(result.headers['set-cookie'], undefined);
    if (method === 'GET') {
      assert.equal(result.headers['content-type'], 'application/octet-stream');
      assert.equal(result.headers['content-length'], String(bytes.length));
      assert.equal(result.headers.date, undefined);
    }
  }
  for (const [url, method, body, headers] of [
    [path, 'HEAD'], [path, 'POST'], [path, 'PUT'],
    [`${base}/result?secret=hidden`, 'POST'], [`${base.replace('build-id', '..')}/result`, 'POST'], [`${base}/result`, 'GET'],
    [path.slice(0, -1), 'GET'], [path.replace(/a{64}/, 'A'.repeat(64)), 'GET'],
    [path.replace('build-id', '..'), 'GET'], [path.replace('build-id', 'id%2Fother'), 'GET'],
    [`${path}?${encodeURIComponent(authorization)}`, 'GET'], [`${path}/second`, 'GET'],
    [path, 'GET', 'body', {'content-length': '4'}],
    [path, 'GET', 'body', {'transfer-encoding': 'chunked'}],
    ['/admin', 'DELETE'], ['/admin', 'POST'], ['/v1/platform/functions/builds/id/upload', 'POST'],
  ]) {
    assert.equal((await f.send(url, method, body, {...headers, authorization})).status, 404);
  }
  assert.equal(calls, 3);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.logs.length >= 18);
  assert.equal(f.logs.join('').includes(authorization), false);
  for (const line of f.logs) {
    const log = JSON.parse(line);
    assert.deepEqual(Object.keys(log), ['method', 'build', 'status', 'bytes', 'complete']);
    assert.ok(log.build === null || log.build === 'build-id');
    assert.equal(log.complete, true);
    assert.equal(log.status, f.logs.indexOf(line) < 3 ? 200 : 404);
    assert.equal(log.bytes, log.status === 200 ? bytes.length : 0);
  }
});

test('oversize packages terminate incompletely, with or without content length', async t => {
  for (const stated of [true, false]) {
    const f = await fixture(t, (_req, res) => {
      res.writeHead(200, stated ? {'content-length': 10 * 1024 * 1024 + 1} : {});
      res.end(Buffer.alloc(10 * 1024 * 1024 + 1));
    });
    const result = await f.send();
    assert.equal(result.complete, false);
    assert.ok((result.body?.length || 0) <= 10 * 1024 * 1024);
    const log = JSON.parse(f.logs[0]);
    assert.equal(log.status, stated ? null : 200);
    assert.equal(log.complete, false);
    assert.ok(stated ? log.bytes === 0 : log.bytes > 0 && log.bytes <= 10 * 1024 * 1024);
  }
});

test('early upload rejections drain a large body before the client reads the answer', {timeout: 15000}, async t => {
  for (const status of [401, 413]) {
    const f = await fixture(t, (_req, res) => {
      // Falcone rejects the token or upload without consuming any request bytes.
      res.writeHead(status, {'content-length': 0});
      res.end();
    });
    const socket = connect(f.relay.address().port, '127.0.0.1');
    t.after(() => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy(new Error('upload stalled')));
    const answer = new Promise((resolve, reject) => {
      const chunks = [];
      socket.on('data', chunk => {
        chunks.push(chunk);
        const response = Buffer.concat(chunks).toString();
        if (response.includes('\r\n\r\n')) resolve(response);
      });
      socket.on('error', reject);
      socket.on('end', () => resolve(Buffer.concat(chunks).toString()));
    });
    await once(socket, 'connect');
    socket.pause();
    const body = Buffer.alloc(20 * 1024 * 1024);
    socket.write(`POST ${base}/result HTTP/1.1\r\nHost: localhost\r\nContent-Length: ${body.length}\r\n\r\n`);
    // Like a blocking HTTP client, finish sending before reading the response.
    socket.write(body, () => socket.resume());
    assert.match(await answer, new RegExp(`^HTTP/1.1 ${status} `));
    assert.equal(JSON.parse(f.logs[0]).status, status);
    socket.destroy();
  }
});

test('four reads per pod reach Falcone; fifth is refused; total deadline aborts and releases slots', async t => {
  let calls = 0;
  const f = await fixture(t, (_req, res) => { calls++; res.write('partial'); });
  const pending = Array.from({length: 4}, () => f.send());
  while (calls < 4) await new Promise(resolve => setImmediate(resolve));
  assert.equal((await f.send(path.replace('build-id', 'another-build'))).status, 429);
  assert.equal(calls, 4);
  assert.deepEqual(JSON.parse(f.logs[0]), {method: 'GET', build: 'another-build', status: 429, bytes: 0, complete: true});
  // Wait for the partial responses to reach the relay before expiring them.
  while (f.streams.length < 4) await new Promise(resolve => setImmediate(resolve));
  f.deadlines.slice(0, 4).forEach(expire => expire());
  for (const result of await Promise.all(pending)) assert.equal(result.complete, false);
  for (const line of f.logs.slice(1)) {
    const log = JSON.parse(line);
    assert.equal(log.status, 200);
    assert.equal(log.bytes, Buffer.byteLength('partial'));
    assert.equal(log.complete, false);
  }
  const next = f.send();
  while (calls < 5) await new Promise(resolve => setImmediate(resolve));
  f.deadlines.at(-1)();
  assert.equal((await next).complete, false);
});

test('slow package reader keeps relay stream buffers bounded by backpressure', async t => {
  const f = await fixture(t, (_req, res) => {
    let remaining = 10 * 1024 * 1024;
    function write() {
      while (remaining > 0) {
        const size = Math.min(16384, remaining);
        remaining -= size;
        if (!res.write(Buffer.alloc(size))) { res.once('drain', write); return; }
      }
      res.end();
    }
    write();
  });
  const req = request({hostname: '127.0.0.1', port: f.relay.address().port, path}, res => res.pause());
  req.on('error', () => {});
  req.end();
  await once(req, 'response');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(f.streams.length, 1);
  const stream = f.streams[0];
  assert.ok(stream.readableLength <= stream.readableHighWaterMark + 65536);
  assert.ok(stream.writableLength <= stream.writableHighWaterMark + 65536);
  assert.equal(stream.readableEnded, false, 'upstream has not been drained into memory');
  req.destroy();
});


test('exactly 10 MiB package succeeds and larger result upload retains its existing allowance', async t => {
  const size = 10 * 1024 * 1024;
  const f = await fixture(t, async (req, res) => {
    if (req.method === 'POST') {
      let received = 0;
      for await (const chunk of req) received += chunk.length;
      assert.equal(received, size + 1);
      res.writeHead(202); res.end('accepted');
    } else {
      res.writeHead(200, {'content-length': size});
      res.end(Buffer.alloc(size, 42));
    }
  });
  const result = await f.send();
  assert.equal(result.complete, true);
  assert.deepEqual(result.body, Buffer.alloc(size, 42));
  const upload = await f.send(`${base}/result`, 'POST', Buffer.alloc(size + 1));
  assert.equal(upload.status, 202);
  assert.equal(upload.body.toString(), 'accepted');
});

test('upstream connection failures return 503; mid-body failures are logged incomplete', async t => {
  for (const partial of [false, true]) {
    const f = await fixture(t, (_req, res) => {
      if (partial) {
        res.writeHead(200, {'content-length': 100});
        res.write('partial');
        setTimeout(() => res.destroy(), 20);
      } else res.destroy();
    });
    const result = await f.send();
    assert.equal(result.status, partial ? 200 : 503);
    assert.equal(result.complete, !partial);
    const log = JSON.parse(f.logs[0]);
    assert.equal(log.status, partial ? 200 : 503);
    assert.equal(log.bytes, partial ? 7 : 0);
    assert.equal(log.complete, !partial);
  }
});

test('disconnecting pipelined reads releases every slot and logs every request once', async t => {
  let calls = 0;
  const f = await fixture(t, (_req, res) => { calls++; res.write('partial'); });
  for (let round = 0; round < 2; round++) {
    const socket = connect(f.relay.address().port, '127.0.0.1');
    await once(socket, 'connect');
    socket.write(Array.from({length: 4}, () => `GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`).join(''));
    while (calls < (round + 1) * 4) await new Promise(resolve => setImmediate(resolve));
    socket.destroy();
    while (f.logs.length < (round + 1) * 4) await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(calls, 8);
  assert.equal(f.logs.length, 8);
  for (const line of f.logs) {
    const log = JSON.parse(line);
    assert.equal(log.complete, false);
    assert.ok(log.status === null || log.status === 200);
  }
  // Late deadlines must not release the same slots a second time.
  f.deadlines.forEach(expire => expire());
  const next = f.send();
  while (calls < 9) await new Promise(resolve => setImmediate(resolve));
  f.deadlines.at(-1)();
  assert.equal((await next).complete, false);
});

test('unavailable Falcone returns 503 and logs zero bytes', async t => {
  const f = await fixture(t, () => assert.fail('closed upstream must not receive a request'));
  await new Promise(resolve => f.upstream.close(resolve));
  const result = await f.send();
  assert.equal(result.status, 503);
  assert.equal(result.complete, true);
  assert.deepEqual(JSON.parse(f.logs[0]), {method: 'GET', build: 'build-id', status: 503, bytes: 0, complete: true});
});

test('deadline before upstream headers logs no status and releases the slot', async t => {
  let calls = 0;
  const f = await fixture(t, () => { calls++; });
  const pending = f.send();
  while (calls < 1) await new Promise(resolve => setImmediate(resolve));
  f.deadlines[0]();
  assert.equal((await pending).complete, false);
  assert.deepEqual(JSON.parse(f.logs[0]), {method: 'GET', build: 'build-id', status: null, bytes: 0, complete: false});
});
