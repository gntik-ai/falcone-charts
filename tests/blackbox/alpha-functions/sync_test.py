"""Sync contract against a loopback server; no external service or credentials."""
import contextlib
import errno
import hashlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from fetch_test import fetch


class SyncTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(dir='.')
        self.directory = Path(self.temporary.name)
        self.entries, self.blobs, self.signatures = [], {}, {}
        self.status, self.generation, self.now = 200, 1, 0
        self.requests = []
        self.truncated = False
        self.refuse = False
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                owner.requests.append((self.path, self.headers.get('If-None-Match')))
                status = 200
                if self.path == '/v1/platform/functions/components':
                    status = owner.status
                    body = json.dumps({'generation': owner.generation, 'components': owner.entries}).encode()
                elif self.path.startswith('/internal/verify/'):
                    digest, staging = self.path[len('/internal/verify/'):].split('/')
                    directory = owner.directory / staging
                    valid = hashlib.sha256((directory / 'component').read_bytes()).hexdigest() == digest[7:]
                    valid &= (directory / 'signature').read_bytes() == owner.signatures[digest]
                    status, body = (204 if valid and not owner.refuse else 422), b''
                else:
                    digest = self.path.rsplit('/', 1)[-1]
                    signature = digest.endswith('.signature.json')
                    digest = digest.removesuffix('.signature.json')
                    body = (owner.signatures if signature else owner.blobs)[digest]
                self.send_response(status)
                self.send_header('ETag', f'"{owner.generation}"')
                self.send_header('Content-Length', str(len(body) + int(owner.truncated)))
                self.end_headers()
                if status not in (304, 404):
                    self.wfile.write(body)
                self.close_connection = True

        self.server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever)
        self.thread.start()
        self.transport = patch.object(fetch.http.client, 'HTTPSConnection',
                                      lambda host, port, **_: http.client.HTTPConnection(host, port, timeout=1))
        self.transport.start()
        self.output = contextlib.redirect_stdout(io.StringIO())
        self.output.__enter__()
        self.sync = fetch.Synchronizer(f'https://127.0.0.1:{self.server.server_port}', [], self.directory,
                                       read_token=lambda: 'fixture', clock=lambda: self.now)

    def tearDown(self):
        self.output.__exit__(None, None, None)
        self.transport.stop()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.temporary.cleanup()

    def entry(self, raw, revision='revision'):
        digest = 'sha256:' + hashlib.sha256(raw).hexdigest()
        self.blobs[digest], self.signatures[digest] = raw, revision.encode()
        return {'action_id': 'action', 'revision_id': revision, 'digest': digest, 'size': len(raw), 'active': True}

    def artifact(self, entry):
        return self.directory / (entry['digest'][7:] + '.wasm')

    def test_add_update_signature_and_conditional_poll(self):
        first = self.entry(b'first')
        self.entries = [first]
        self.assertEqual(self.sync.step(), 5)
        self.assertEqual(self.artifact(first).read_bytes(), b'first')
        # Same digest, new revision and detached signature; do not download bytes again.
        self.entries = [self.entry(b'first', 'new-revision')]
        self.generation = 2
        self.requests.clear()
        self.sync.step()
        self.assertEqual(self.artifact(first).with_suffix('.signature.json').read_bytes(), b'new-revision')
        self.assertFalse(any(path.endswith(first['digest']) and '/components/' in path for path, _ in self.requests))
        self.assertEqual(self.requests[0][1], '"1"')
        second = self.entry(b'updated')
        self.entries, self.generation = [second], 3
        self.sync.step()
        self.assertTrue(self.artifact(first).exists())
        self.assertEqual(self.artifact(second).read_bytes(), b'updated')
        self.status = 304
        self.requests.clear()
        self.sync.step()
        self.assertEqual(len(self.requests), 1)
        self.assertEqual(self.requests[0][1], '"3"')

    def test_gc_waits_and_keeps_fixed_and_inactive_listed_components(self):
        fixed, obsolete, inactive = [self.entry(raw) for raw in (b'fixed', b'old', b'inactive')]
        inactive['active'] = False
        self.sync.fixed = [fixed]
        self.entries = [obsolete, inactive]
        self.sync.step()
        self.entries, self.generation = [inactive], 2
        self.sync.step()
        self.status, self.now = 304, 599
        self.sync.step()
        self.assertTrue(self.artifact(obsolete).exists())
        self.now = 600
        self.sync.step()
        self.assertFalse(self.artifact(obsolete).exists())
        self.assertFalse(self.artifact(obsolete).with_suffix('.signature.json').exists())
        self.assertTrue(self.artifact(fixed).exists())
        self.assertTrue(self.artifact(inactive).exists())

    def test_404_uses_fixed_list_and_retries_after_one_minute(self):
        dynamic = self.entry(b'dynamic')
        self.entries = [dynamic]
        self.sync.step()
        fixed = self.entry(b'fixed')
        self.sync.fixed, self.status = [fixed], 404
        self.assertEqual(self.sync.step(), 60)
        self.assertTrue(self.artifact(fixed).exists())
        self.assertIsNone(self.sync.etag)
        self.assertTrue(self.artifact(dynamic).exists())
        self.now = 600
        self.assertEqual(self.sync.step(), 60)
        self.assertFalse(self.artifact(dynamic).exists())
        self.assertTrue(self.artifact(fixed).exists())
        self.status = 200
        self.assertEqual(self.sync.step(), 5)

    def test_partial_download_refusal_and_full_volume_preserve_published_files(self):
        old = self.entry(b'old')
        self.entries = [old]
        self.sync.step()
        before = {p.name: p.read_bytes() for p in self.directory.iterdir()}
        new = self.entry(b'new')
        self.entries, self.generation, self.now = [new], 2, 1000
        self.sync.absent[old['digest']] = 0
        for mode in ('partial', 'full', 'signature'):
            with self.subTest(mode=mode):
                self.truncated, self.refuse = mode == 'partial', mode == 'signature'
                original = fetch.download

                def download(*args, **kwargs):
                    result = original(*args, **kwargs)
                    if mode == 'full':
                        raise OSError(errno.ENOSPC, 'volume full')
                    return result

                with patch.object(fetch, 'download', download), self.assertRaises(Exception):
                    self.sync.step()
                self.assertEqual({p.name: p.read_bytes() for p in self.directory.iterdir()}, before)
                self.assertEqual(self.sync.etag, '"1"')
        # A failed signature-only update must also retain the existing signature.
        self.entries, self.truncated = [old], False
        with self.assertRaises(fetch.FetchFailure):
            self.sync.step()
        self.assertEqual({p.name: p.read_bytes() for p in self.directory.iterdir()}, before)

    def test_server_down_preserves_files_and_loop_backs_off_without_exiting(self):
        old = self.entry(b'old')
        self.entries = [old]
        self.sync.step()
        self.server.shutdown()
        self.server.server_close()
        delays = []

        class Stop(Exception):
            pass

        def wait(delay):
            delays.append(delay)
            if len(delays) == 6:
                raise Stop()

        with self.assertRaises(Stop):
            fetch.sync_forever(self.sync, wait=wait)
        self.assertEqual(delays, [5, 10, 20, 40, 60, 60])
        self.assertTrue(self.artifact(old).exists())

    def test_invalid_list_cannot_remove_anything(self):
        old = self.entry(b'old')
        self.entries = [old]
        self.sync.step()
        self.entries, self.now = [{'digest': 'invalid'}], 1000
        with self.assertRaises(ValueError):
            self.sync.step()
        self.assertTrue(self.artifact(old).exists())


if __name__ == '__main__':
    unittest.main()
