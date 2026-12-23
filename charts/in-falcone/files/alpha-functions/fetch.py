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
import tempfile
import time
from urllib.parse import quote, urlsplit

MAX_COMPONENT = 64 * 1024 * 1024
MAX_SIGNATURE = 16 * 1024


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


def verify_artifact(endpoint, digest, context=None):
    # The loopback relay uses Node's established Ed25519 verifier and the same
    # public component signer as the worker. No credential leaves this process.
    url = urlsplit(endpoint)
    connection = http.client.HTTPSConnection(url.hostname, url.port or 443,
                                              timeout=15, context=context)
    try:
        connection.request('GET', '/internal/verify/' + digest)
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
        raise SystemExit(1)
    signal.signal(signal.SIGTERM, stop)
    directory = Path('/var/lib/falcone/artifacts')
    try:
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


if __name__ == '__main__':
    main()
