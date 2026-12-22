"""Offline delivery checks; credentials stay in memory, artifacts are disposable."""
import contextlib
import hashlib
import http.client
import importlib.util
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[3] / 'charts/in-falcone/files/alpha-functions/fetch.py'
spec = importlib.util.spec_from_file_location('alpha_fetch', SOURCE)
fetch = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fetch)


class FetchTests(unittest.TestCase):
    def test_waits_for_every_component_and_rereads_rotated_token(self):
        entries = [{'action_id': 'first'}, {'action_id': 'second'}]
        attempts, delays, tokens = [], [], []

        def deliver(endpoint, token, entry, directory, context):
            attempts.append(entry['action_id'])
            tokens.append(token)
            if len(attempts) in (1, 3):
                raise ValueError('response must never be logged')

        def wait(delay):
            delays.append(delay)
            # Completion (and hence init success/readiness) has not happened yet.
            self.assertNotIn('all listed', output.getvalue())

        output = io.StringIO()
        with contextlib.redirect_stdout(output), patch.object(fetch, 'fetch_one', deliver):
            fetch.fetch_all('https://unused.invalid', entries, None, wait=wait,
                            read_token=lambda: str(len(attempts)))
        self.assertEqual(attempts, ['first', 'first', 'second', 'second'])
        self.assertEqual(tokens, ['0', '1', '2', '3'])
        self.assertEqual(delays, [30, 30])
        self.assertEqual(output.getvalue().count('retrying in 30 seconds'), 2)
        self.assertIn('all listed components fetched and verified', output.getvalue())
        self.assertNotIn('response must never be logged', output.getvalue())

    def test_refused_corrupt_and_truncated_downloads_retry_without_half_pairs(self):
        component = b'public component bytes'
        digest = hashlib.sha256(component).hexdigest()
        entry = {'action_id': 'scoped-function', 'digest': 'sha256:' + digest}
        requests = []
        attempt = 0
        verifications = []

        class Response(io.BytesIO):
            status = 200

            def getheader(self, name):
                if name == 'Content-Length':
                    return str(len(self.getvalue()) + (1 if attempt == 3 else 0))
                return None

        class Connection:
            def __init__(self, *args, **kwargs):
                self.path = ''

            def request(self, method, path, headers):
                nonlocal attempt
                self.path = path
                requests.append(path)
                if not path.endswith('.signature.json'):
                    attempt += 1

            def getresponse(self):
                if attempt == 1:
                    raise http.client.HTTPException('closed window')
                if self.path.endswith('.signature.json'):
                    return Response(b'public signature evidence')
                return Response(b'corrupt bytes' if attempt == 2 else component)

            def close(self):
                pass

        with tempfile.TemporaryDirectory(dir=SOURCE.parents[4]) as directory:
            directory = Path(directory)
            delays = []

            def wait(delay):
                delays.append(delay)
                self.assertEqual(list(directory.iterdir()), [])

            def verify(endpoint, digest, context):
                verifications.append(digest)
                if len(verifications) == 1:
                    raise ValueError('untrusted evidence')

            with patch.object(fetch, 'verify_artifact', side_effect=verify), patch.object(fetch.http.client, 'HTTPSConnection', Connection), contextlib.redirect_stdout(io.StringIO()):
                fetch.fetch_all('https://unused.invalid', [entry], directory,
                                wait=wait, read_token=lambda: 'memory-only')
            self.assertEqual(delays, [30, 30, 30, 30])
            self.assertEqual(len(verifications), 2)
            self.assertEqual((directory / (digest + '.wasm')).read_bytes(), component)
            self.assertEqual(len(list(directory.iterdir())), 2)

    def test_bad_configuration_exits_unsuccessfully(self):
        class Directory:
            def iterdir(self):
                return iter([])

        with patch.object(fetch.signal, 'signal') as register, patch.object(fetch, 'Path', return_value=Directory()), patch.dict(fetch.os.environ, {}, clear=True), contextlib.redirect_stdout(io.StringIO()) as output:
            with self.assertRaises(SystemExit) as result:
                fetch.main()
        self.assertEqual(result.exception.code, 1)
        self.assertIn('pool remains unready', output.getvalue())
        with self.assertRaises(SystemExit) as stopped:
            register.call_args.args[1]()
        self.assertEqual(stopped.exception.code, 1, 'termination cannot complete init successfully')


if __name__ == '__main__':
    unittest.main()
