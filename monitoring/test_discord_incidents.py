from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError
import json
import io
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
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
        self.inc = d.Incidents(self.db, 'production', self.post, 'cheapestgo')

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

    def test_both_brands_can_open_and_recover_the_same_incident(self):
        air = Mock()
        with patch.object(d, 'credentials', side_effect=[('cg', 'cg-role'), ('air', 'air-role')]) as creds, \
             patch.object(d.sqlite3, 'connect', side_effect=[self.db, sqlite3.connect(':memory:')]) as connect, \
             patch.dict(d.os.environ, {'DISCORD_ENVIRONMENT':'production'}), \
             patch.object(d.sys, 'argv', ['test','receive']), patch.object(d, 'serve') as serve, patch.object(d, 'post', air):
            d.main()
            self.assertEqual([c.args for c in creds.call_args_list], [('cheapestgo',), ('airanggo',)])
            self.assertNotEqual(*[c.args[0] for c in connect.call_args_list])
            for status in ['firing', 'firing', 'resolved']:
                alerts = [{'labels': {'brand': brand, 'environment':'production','alertname':'CheapestGoServerErrors'},
                           'startsAt':self.start, 'status':status} for brand in ['airanggo','cheapestgo']]
                for receiver in serve.call_args.args[0]:
                    receiver.receive({'alerts':alerts})
            self.assertEqual([(c.args[0], c.args[1], c.args[-1]) for c in air.call_args_list],
                             [('cg','cg-role',True),('air','air-role',True),('cg','cg-role',False),('air','air-role',False)])
            self.assertIn('[AirangGo KR]', air.call_args_list[1].args[2])
            list(serve.call_args.args[0])[1].db.close()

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

    def test_live_probe_routes_outages_and_recoveries_to_their_webhooks(self):
        # Exercise the real HTTP probe and Discord POST against disposable local endpoints.
        outages = iter(['air', 'air', '', 'database', 'database', 'database', '', 'staff', 'staff', ''])
        state = {'outage': next(outages)}
        messages = []

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                status, mime = 200, 'application/json'
                brand = 'airanggo' if self.path.startswith('/airanggo/') else 'cheapestgo'
                if self.path.endswith('/health/ready'):
                    broken = state['outage'] == 'database'
                    status, body = (503, b'{"status":"unavailable"}') if broken else (200, b'{"status":"ready"}')
                elif self.path.endswith('/health'):
                    body = json.dumps({'status':'ok', 'brand':d.BRANDS[brand]}).encode()
                else:
                    mime, body = 'text/html', brand.encode()
                    if (state['outage'] == 'air' and brand == 'airanggo') or (state['outage'] == 'staff' and self.path == '/staff/login'):
                        status = 503
                self.send_response(status)
                self.send_header('Content-Type', mime)
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                messages.append((self.path, body['embeds'][0]['title'], body['allowed_mentions']['roles']))
                self.send_response(204)
                self.end_headers()

            def log_message(self, *args):
                pass

        def tick(_seconds):
            try:
                state['outage'] = next(outages)
            except StopIteration:
                raise KeyboardInterrupt

        with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            base = f'http://127.0.0.1:{server.server_port}'
            sites = {('production', brand):base+'/'+brand for brand in d.BRANDS}
            stores = {}
            role = '123456789012345678'
            for scope in d.LABELS:
                db = sqlite3.connect(':memory:')
                self.addCleanup(db.close)
                stores[scope] = d.Incidents(db, 'production', lambda *args, scope=scope: d.post(base+'/'+scope, role, *args), scope)
            try:
                with patch.dict(d.STOREFRONTS, sites, clear=True), patch.dict(d.STAFF, {'production':base+'/staff'}), patch.object(d.time,'sleep',side_effect=tick):
                    with self.assertRaises(KeyboardInterrupt):
                        d.probe_loop('production', stores)
            finally:
                server.shutdown()
                thread.join()
        for n, (scope, name) in enumerate([('airanggo','Storefront'), ('platform','Database readiness'), ('platform','Staff sign-in')]):
            label = d.LABELS[scope]
            self.assertEqual(messages[n*2:n*2+2], [
                ('/'+scope+'?wait=true', f'[{label}] Incident opened - {name}', [role]),
                ('/'+scope+'?wait=true', f'[{label}] Recovered - {name}', [])])
        self.assertEqual(len(messages), 6)

    def test_four_channel_smoke(self):
        for environment in ['staging','production']:
            with patch.dict(d.os.environ, {'DISCORD_ENVIRONMENT':environment}), patch.object(d.sys, 'argv',['test','smoke']), \
                 patch.object(d, 'credentials', side_effect=lambda ch:(ch,'role')), patch.object(d, 'post') as send:
                for brand in d.BRANDS:
                    with patch.dict(d.os.environ, {'DISCORD_BRAND':brand}):
                        d.main()
                air = 'bookings' if environment == 'production' else 'airanggo_bookings'
                self.assertEqual([(c.args[0],c.args[-1]) for c in send.call_args_list], [('bookings',False),('chats',True),('platform',True),(air,False)])
                self.assertIn('AirangGo KR', send.call_args.args[2])
                self.assertTrue(all(f'[{environment} TEST]' in c.args[2] for c in send.call_args_list))

    def test_public_contracts(self):
        with patch.object(d.http,'open') as get:
            res = get.return_value.__enter__.return_value; res.status = 200
            res.read.return_value=b'{"status":"ready"}'; self.assertTrue(d.healthy(('https://example.invalid',{'status':'ready'})))
            res.read.return_value=b'{"status":"ok","brand":"CheapestGo"}'
            self.assertFalse(d.healthy(('https://airanggo.com/api/v2/health',{'status':'ok','brand':'AirangGo'})))
            res.read.return_value=b'{"status":"ok","brand":"AirangGo"}'
            self.assertTrue(d.healthy(('https://airanggo.com/api/v2/health',{'status':'ok','brand':'AirangGo'})))
            get.side_effect=OSError('network'); self.assertFalse(d.healthy(('https://example.invalid',{'status':'ok'})))

    def test_shared_readiness_uses_second_site_if_first_cannot_confirm(self):
        unavailable = HTTPError('https://example.invalid',503,'Unavailable',{},io.BytesIO(b'{"status":"unavailable"}'))
        with patch.object(d.http, 'open') as get:
            ready = get.return_value
            ready.__enter__.return_value.status = 200
            ready.__enter__.return_value.read.return_value = b'{"status":"ready"}'
            get.side_effect = [unavailable, ready]
            self.assertTrue(d.database_ready(['https://cheapestgo.com','https://airanggo.com']))
            get.side_effect = OSError('unreachable')
            self.assertIsNone(d.database_ready(['https://cheapestgo.com','https://airanggo.com']))


if __name__ == '__main__':
    unittest.main()
