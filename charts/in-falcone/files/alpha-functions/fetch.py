#!/usr/bin/env python3
"""Retrying scoped Falcone component fetch. Never logs response or credential data."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import signal
import shutil
import ssl
import sys
import tempfile
import time
from urllib.parse import quote, urlsplit

MAX_COMPONENT = 64 * 1024 * 1024
MAX_SIGNATURE = 16 * 1024
SYNC_READY_MARKER = '.sync-ready'


class FetchFailure(Exception):
    def __init__(self, reason):
        self.reason = reason


def failure_reason(error):
    if isinstance(error, FetchFailure):
        return error.reason
    # SSL errors are also OSErrors; classify them before connection failures.
    if isinstance(error, ssl.SSLError):
        return 'tls_error'
    if isinstance(error, (OSError, http.client.HTTPException)):
        return 'connection_error'
    return 'other'


def reset_directory(directory):
    # This emptyDir belongs exclusively to init until it completes. On an init
    # retry, discard even SIGKILL leftovers and rebuild the operator's snapshot.
    for path in directory.iterdir():
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink()


def download(address, token, limit, destination, context=None):
    url = urlsplit(address)
    # Deliberately no proxy, redirect, cookies, or environment credential support.
    connection = http.client.HTTPSConnection(url.hostname, url.port or 443,
                                              timeout=15, context=context)
    try:
        connection.request('GET', url.path, headers={'Authorization': 'Bearer ' + token})
        response = connection.getresponse()
        if response.status != 200:
            raise FetchFailure(f'http_{response.status}')
        expected = response.getheader('Content-Length')
        # Both merged Falcone routes declare a length. Require it so an early
        # EOF of the evidence file cannot be mistaken for a complete transfer.
        if expected is None or response.getheader('Transfer-Encoding') is not None:
            raise ValueError('fetch length required')
        expected = int(expected)
        if not 0 < expected <= limit:
            raise ValueError('size refused')
        size = 0
        digest = hashlib.sha256()
        while chunk := response.read(min(65536, limit + 1 - size)):
            size += len(chunk)
            if size > limit:
                raise ValueError('size refused')
            digest.update(chunk)
            destination.write(chunk)
        if expected != size:
            raise ValueError('incomplete fetch')
        destination.flush()
        os.fsync(destination.fileno())
        return digest.hexdigest()
    finally:
        connection.close()


def verify_artifact(endpoint, digest, context=None, staging=None):
    # The loopback relay uses Node's established Ed25519 verifier and the same
    # public component signer as the worker. No credential leaves this process.
    url = urlsplit(endpoint)
    connection = http.client.HTTPSConnection(url.hostname, url.port or 443,
                                              timeout=15, context=context)
    try:
        connection.request('GET', '/internal/verify/' + digest + ('/' + staging.name if staging else ''))
        if connection.getresponse().status != 204:
            raise FetchFailure('signature_refused')
    finally:
        connection.close()


def fetch_one(endpoint, token, entry, directory, context=None):
    digest = entry['digest']
    if not re.fullmatch(r'sha256:[0-9a-f]{64}', digest):
        raise ValueError('invalid digest')
    action = entry['action_id']
    if not isinstance(action, str) or not action or action in ('.', '..'):
        raise ValueError('invalid action')
    hex_digest = digest[7:]
    targets = [directory / (hex_digest + suffix) for suffix in ('.wasm', '.signature.json')]
    # Init retries must not leave a previously published half-pair behind.
    for path in targets:
        path.unlink(missing_ok=True)
    url = endpoint.rstrip('/') + '/v1/platform/functions/' + quote(action, safe='') + '/components/' + digest
    try:
        with tempfile.TemporaryDirectory(prefix='.fetch-', dir=directory) as staging:
            component = Path(staging) / 'component'
            signature = Path(staging) / 'signature'
            with component.open('wb') as output:
                actual = download(url, token, MAX_COMPONENT, output, context)
            if actual != hex_digest:
                raise FetchFailure('digest_mismatch')
            with signature.open('wb') as output:
                download(url + '.signature.json', token, MAX_SIGNATURE, output, context)
            # Publish only while init owns the directory, then verify provenance.
            # Refusals remove both files before the bounded retry.
            os.replace(signature, targets[1])
            os.replace(component, targets[0])
            verify_artifact(endpoint, digest, context)
    except BaseException:
        for path in targets:
            path.unlink(missing_ok=True)
        raise


def main():
    def stop(*_):
        raise SystemExit(0 if '--sync' in sys.argv else 1)
    signal.signal(signal.SIGTERM, stop)
    directory = Path('/var/lib/falcone/artifacts')
    try:
        if '--sync' not in sys.argv:
            reset_directory(directory)
    except OSError:
        print('component directory reset failed', flush=True)
        raise SystemExit(1) from None
    try:
        endpoint = os.environ['FALCONE_FETCH_ENDPOINT']
        url = urlsplit(endpoint)
        if url.scheme != 'https' or not url.hostname or url.username or url.password or url.query or url.fragment or url.path not in ('', '/'):
            raise ValueError('invalid endpoint')
        entries = json.loads(Path('/etc/falcone/components/components.json').read_text())
        if not isinstance(entries, list):
            raise ValueError('invalid list')
        context = ssl.create_default_context(cafile='/etc/falcone/fetch-ca/ca.pem') if os.environ.get('FALCONE_FETCH_CA') else None
    except Exception:
        print('component fetch configuration refused; pool remains unready', flush=True)
        raise SystemExit(1) from None
    if '--sync' in sys.argv:
        sync_forever(Synchronizer(endpoint, entries, directory, context,
                                  ca_file='/etc/falcone/fetch-ca/ca.pem' if os.environ.get('FALCONE_FETCH_CA') else None))
    else:
        fetch_all(endpoint, entries, directory, context)


def fetch_all(endpoint, entries, directory, context=None, wait=time.sleep, read_token=None):
    read_token = read_token or (lambda: Path('/etc/falcone/fetch-credential/token').read_text().strip())
    for index, entry in enumerate(entries):
        attempt = 0
        while True:
            attempt += 1
            try:
                # The token refresher replaces this file while the window is closed.
                try:
                    token = read_token()
                    if not token or any(char.isspace() for char in token):
                        raise ValueError('invalid credential')
                except Exception:
                    raise FetchFailure('token_unavailable') from None
                fetch_one(endpoint, token, entry, directory, context)
                break
            except Exception as error:
                reason = failure_reason(error)
                print(f'component {index + 1}/{len(entries)} fetch attempt {attempt} failed: {reason}; pool remains unready; retrying in 30 seconds', flush=True)
                wait(30)
    print('all listed components fetched and verified', flush=True)


def validate_entry(entry, dynamic=False):
    if not isinstance(entry, dict) or not re.fullmatch(r'sha256:[0-9a-f]{64}', entry.get('digest', '')):
        raise ValueError('invalid digest')
    if not isinstance(entry.get('action_id'), str) or not re.fullmatch(r'[A-Za-z0-9_-]+', entry['action_id']):
        raise ValueError('invalid action')
    if dynamic and (not isinstance(entry.get('revision_id'), str) or not entry['revision_id']
                    or type(entry.get('active')) is not bool
                    or type(entry.get('size')) is not int or not 0 < entry['size'] <= MAX_COMPONENT):
        raise ValueError('invalid component')


def component_list(endpoint, token, etag, context):
    url = urlsplit(endpoint)
    connection = http.client.HTTPSConnection(url.hostname, url.port or 443, timeout=15, context=context)
    try:
        headers = {'Authorization': 'Bearer ' + token}
        if etag:
            headers['If-None-Match'] = etag
        connection.request('GET', '/v1/platform/functions/components', headers=headers)
        response = connection.getresponse()
        if response.status in (304, 404):
            return response.status, None, None
        if response.status != 200:
            raise FetchFailure('list_refused')
        limit = 4 * 1024 * 1024
        raw = response.read(limit + 1)
        if len(raw) > limit:
            raise ValueError('list too large')
        length = response.getheader('Content-Length')
        if length is not None and int(length) != len(raw):
            raise ValueError('incomplete list')
        payload = json.loads(raw)
        if not isinstance(payload, dict) or 'generation' not in payload or not isinstance(payload.get('components'), list):
            raise ValueError('invalid list')
        for entry in payload['components']:
            validate_entry(entry, dynamic=True)
        return 200, payload['components'], response.getheader('ETag')
    finally:
        connection.close()


def sync_one(endpoint, token, entry, directory, context):
    """Verify private staging files before changing any worker-visible name."""
    validate_entry(entry)
    digest = entry['digest']
    component = directory / (digest[7:] + '.wasm')
    signature = directory / (digest[7:] + '.signature.json')
    url = endpoint.rstrip('/') + '/v1/platform/functions/' + quote(entry['action_id'], safe='') + '/components/' + digest
    with tempfile.TemporaryDirectory(prefix='.fetch-', dir=directory) as temporary:
        staging = Path(temporary)
        staged_component = staging / 'component'
        if component.exists():
            # Same filesystem, no duplicate component bytes or partially written files.
            os.link(component, staged_component)
        else:
            with staged_component.open('wb') as output:
                if download(url, token, MAX_COMPONENT, output, context) != digest[7:]:
                    raise FetchFailure('digest_mismatch')
        if 'size' in entry and staged_component.stat().st_size != entry['size']:
            raise ValueError('size mismatch')
        with (staging / 'signature').open('wb') as output:
            download(url + '.signature.json', token, MAX_SIGNATURE, output, context)
        verify_artifact(endpoint, digest, context, staging)
        # Atomic per file, not an atomic pair. Existing bytes are content addressed.
        os.replace(staging / 'signature', signature)
        if not component.exists():
            os.replace(staged_component, component)


class Synchronizer:
    def __init__(self, endpoint, fixed, directory, context=None, read_token=None, clock=time.monotonic, ca_file=None):
        for entry in fixed:
            validate_entry(entry)
        self.endpoint, self.fixed, self.directory, self.context = endpoint, fixed, directory, context
        self.read_token = read_token or (lambda: Path('/etc/falcone/fetch-credential/token').read_text().strip())
        self.ca_file, self.ca_bytes = ca_file, None
        self.clock = clock
        self.etag, self.entries = None, None
        self.absent = {}

    def step(self):
        if self.ca_file:
            ca_bytes = Path(self.ca_file).read_bytes()
            if ca_bytes != self.ca_bytes:
                # Build a fresh store, so removed certificates are no longer trusted.
                context = ssl.create_default_context(cadata=ca_bytes.decode('ascii'))
                self.context, self.ca_bytes = context, ca_bytes
        token = self.read_token()
        if not token or any(char.isspace() for char in token):
            raise FetchFailure('token_unavailable')
        status, entries, etag = component_list(self.endpoint, token, self.etag, self.context)
        if status == 304 and self.entries is None:
            raise ValueError('unsolicited 304')
        desired = self.entries if status == 304 else entries
        # Compatibility mode uses only the operator's fixed list.
        if status == 404:
            desired = []
        combined = {e['digest']: e for e in self.fixed}
        combined.update({e['digest']: e for e in desired})
        for entry in combined.values():
            component = self.directory / (entry['digest'][7:] + '.wasm')
            signature = self.directory / (entry['digest'][7:] + '.signature.json')
            if status == 200 or not component.exists() or not signature.exists():
                sync_one(self.endpoint, token, entry, self.directory, self.context)
        # Do not advance the validator on a partial reconciliation: retry the snapshot.
        if status == 200:
            self.entries, self.etag = entries, etag
        if status == 404:
            self.etag, self.entries = None, None
        now = self.clock()
        for digest in combined:
            self.absent.pop(digest, None)
        removed = 0
        for component in self.directory.glob('*.wasm'):
            digest = 'sha256:' + component.stem
            if not re.fullmatch(r'sha256:[0-9a-f]{64}', digest) or digest in combined:
                continue
            since = self.absent.setdefault(digest, now)
            if now - since >= 600:
                component.unlink()
                component.with_suffix('.signature.json').unlink(missing_ok=True)
                self.absent.pop(digest, None)
                removed += 1
        print(f'components listed {len(combined)} removed {removed}', flush=True)
        return 60 if status == 404 else 5


def sync_forever(synchronizer, wait=time.sleep):
    failures = 0
    started = synchronizer.clock()
    ready = False
    while True:
        try:
            delay = synchronizer.step()
            failures = 0
        except Exception:
            failures += 1
            delay = min(60, 5 * 2 ** min(failures - 1, 4))
            print(f'components sync failures {failures}', flush=True)
        # Readiness gates the initial reconciliation, not later refreshes. A bad
        # component must not keep the entire pool closed indefinitely.
        if not ready and (failures == 0 or synchronizer.clock() - started >= 60):
            (synchronizer.directory / SYNC_READY_MARKER).touch()
            ready = True
        wait(delay)


if __name__ == '__main__':
    main()
