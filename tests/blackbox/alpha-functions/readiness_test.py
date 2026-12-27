"""Initial sync readiness uses completed rounds and a bounded failure window."""
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fetch_test import fetch


class StopLoop(BaseException):
    pass


class ReadinessTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(dir='.')
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        self.marker = self.directory / fetch.SYNC_READY_MARKER
        self.now = 0
        self.sync = fetch.Synchronizer('https://fixture', [], self.directory,
                                       read_token=lambda: 'fixture', clock=lambda: self.now)

    def stop(self, delay):
        raise StopLoop()

    def test_marker_follows_successful_round_including_404(self):
        for status in (200, 404):
            with self.subTest(status=status):
                self.marker.unlink(missing_ok=True)

                def listed(*args):
                    self.assertFalse(self.marker.exists())
                    return status, [], None

                with patch.object(fetch, 'component_list', listed), self.assertRaises(StopLoop):
                    fetch.sync_forever(self.sync, wait=self.stop)
                self.assertTrue(self.marker.is_file())

    def test_failed_round_opens_readiness_only_after_sixty_seconds(self):
        rounds = []

        def fail(*args):
            rounds.append(self.now)
            self.assertFalse(self.marker.exists())
            raise fetch.FetchFailure('signature_refused')

        def wait(delay):
            if self.now < 60:
                self.assertFalse(self.marker.exists())
                self.now += delay
            else:
                self.assertTrue(self.marker.is_file())
                raise StopLoop()

        entry = {'action_id': 'action', 'digest': 'sha256:' + 'a' * 64}
        self.sync.fixed = [entry]
        with patch.object(fetch, 'component_list', return_value=(200, [], None)), \
                patch.object(fetch, 'sync_one', fail), self.assertRaises(StopLoop):
            fetch.sync_forever(self.sync, wait=wait)
        self.assertEqual(rounds, [0, 5, 15, 35, 75])

    def test_existing_marker_does_not_skip_reconciliation(self):
        self.marker.touch()
        entry = {'action_id': 'action', 'digest': 'sha256:' + 'b' * 64}
        self.sync.fixed = [entry]
        with patch.object(fetch, 'component_list', return_value=(200, [], None)), \
                patch.object(fetch, 'sync_one') as sync_one, self.assertRaises(StopLoop):
            fetch.sync_forever(self.sync, wait=self.stop)
        sync_one.assert_called_once_with(self.sync.endpoint, 'fixture', entry, self.directory, None)
        self.assertTrue(self.marker.is_file())


if __name__ == '__main__':
    unittest.main()
