from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
import json
import io
import discord_incidents as d


class Routing(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.post = Mock()
        self.restart()
        self.start = '2026-12-10T10:00:00Z'

    def restart(self):
        self.db = sqlite3.connect(str(Path(self.temp.name) / 'state.db'))
        self.addCleanup(self.db.close)
        self.inc = d.Incidents(self.db, 'production', self.post)

    def alert(self, status='firing', **labels):
        self.inc.receive({'alerts': [{'labels': {'alertname': 'CheapestGoServerErrors', 'brand': 'cheapestgo',
            'environment': 'production', **labels}, 'annotations': {'text': '@everyone private@example.test'},
            'startsAt': self.start, 'status': status}]})

    def test_open_repeat_restart_and_recovery(self):
        self.alert(environment='staging'); self.alert(brand='airanggo'); self.alert(alertname='unknown')
        self.assertFalse(self.post.called)
        self.alert(); self.restart(); self.alert(); self.alert('resolved'); self.alert()
        self.assertEqual([c.args[-1] for c in self.post.call_args_list], [True, False])
        self.assertNotIn('private', str(self.post.call_args_list))
        self.start = '2026-12-10T12:00:00Z'; self.alert(); self.assertEqual(self.post.call_count, 3)

    def test_provider_failure_is_separate_and_delivery_is_retried(self):
        labels = {'alertname':'CheapestGoSupplierFailures', 'provider':'travelgatex'}
        self.post.side_effect = d.RateLimited(60)
        with self.assertRaises(RuntimeError): self.alert(**labels)
        self.post.side_effect = None
        with self.assertRaises(RuntimeError): self.alert(**labels)
        self.assertEqual(self.post.call_count, 1)
        self.db.execute('DELETE FROM throttle'); self.db.commit(); self.alert(**labels)
        self.assertIn('travelgatex', self.post.call_args.args[0])

    def test_discord_payload_mentions_only_the_chosen_role(self):
        role = '123456789012345678'
        with patch.object(d.http, 'open') as send:
            send.return_value.__enter__.return_value.status = 200
            d.post('https://example.invalid', role, 'Incident', 'Summary', True)
            payload = json.loads(send.call_args.args[0].data)
            self.assertEqual(payload['allowed_mentions'], {'parse': [], 'roles':[role]})
            d.post('https://example.invalid', role, 'Recovered', 'Summary', False)
            self.assertEqual(json.loads(send.call_args.args[0].data)['content'], '')
            send.side_effect = HTTPError('https://example.invalid',429,'limited',{},io.BytesIO(b'{"retry_after":2}'))
            with self.assertRaises(d.RateLimited): d.post('https://example.invalid',role,'Incident','Retry',True)

    def test_independent_outage_probe(self):
        outcomes = [[], ['API','staff sign-in'], ['API'], ['API'], []]
        with patch.object(d, 'probe', side_effect=outcomes), patch.object(d.time, 'sleep', side_effect=[None]*4+[KeyboardInterrupt]):
            with self.assertRaises(KeyboardInterrupt): d.probe_loop(self.inc)
        self.assertEqual([c.args[-1] for c in self.post.call_args_list], [True, False])

    def test_three_channel_smoke(self):
        with patch.dict(d.os.environ, {'DISCORD_ENVIRONMENT': 'staging'}), patch.object(d.sys, 'argv', ['test','smoke']), \
             patch.object(d, 'credentials', side_effect=lambda ch: (ch,'role')), patch.object(d, 'post') as send:
            d.main()
        self.assertEqual([(c.args[0],c.args[-1]) for c in send.call_args_list], [('bookings',False),('chats',True),('errors',True)])
        self.assertTrue(all('[staging TEST]' in c.args[2] for c in send.call_args_list))

    def test_public_contracts(self):
        expected = {'ok': b'{"status":"ok"}', 'ready': b'{"status":"ready"}'}
        with patch.object(d.http,'open') as get:
            res = get.return_value.__enter__.return_value; res.status = 200
            for status, value in expected.items():
                res.read.return_value=value; self.assertTrue(d.healthy(('https://example.invalid',status)))
            res.read.return_value=b'{"status":"unavailable"}'; self.assertFalse(d.healthy(('https://example.invalid','ready')))
            get.side_effect=OSError('network'); self.assertFalse(d.healthy(('https://example.invalid','ok')))


if __name__ == '__main__':
    unittest.main()
