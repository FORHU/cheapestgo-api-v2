"""Discord incident receiver and independently hosted public availability probe."""
import argparse
import json
import os
import re
import sqlite3
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


http = build_opener(NoRedirect())
PROVIDERS = {'duffel', 'mystifly', 'travelgatex', 'etg'}
ENVS = {'production': ('https://cheapestgo.com', 'https://staff.cheapestgo.com'),
        'staging': ('https://dev.cheapestgo.com', 'https://admin-dev.cheapestgo.com')}


def credentials(channel):
    name = f'DISCORD_{channel.upper()}_WEBHOOK_URL'
    url = os.environ.get(name) or Path(f'/run/secrets/discord-{channel}').read_text().strip()
    role = os.environ.get('DISCORD_ON_CALL_ROLE_ID') or Path('/run/secrets/discord-role').read_text().strip()
    if not re.fullmatch(r'https://discord\.com/api/webhooks/\d+/[\w-]+', url) or not re.fullmatch(r'\d{17,20}', role):
        raise ValueError('Invalid Discord destination or on-call role')
    return url, role


def post(url, role, title, description, urgent):
    body = {'content': f'<@&{role}>' if urgent else '', 'allowed_mentions': {'parse': [], 'roles': [role] if urgent else []},
            'embeds': [{'title': title, 'description': description, 'timestamp': datetime.now(timezone.utc).isoformat()}]}
    req = Request(url + '?wait=true', data=json.dumps(body).encode(), headers={'Content-Type': 'application/json', 'User-Agent': 'CheapestGo-Alerts/1.0'})
    # Failing with a sanitized exception keeps credentials out of cron and HTTP logs.
    try:
        with http.open(req, timeout=6) as response:
            if not 200 <= response.status < 300:
                raise RuntimeError('Discord rejected delivery')
    except HTTPError as e:
        if e.code == 429:
            try:
                seconds = float(json.loads(e.read(16384))['retry_after'])
            except (ValueError, TypeError, KeyError):
                seconds = 60
            raise RateLimited(seconds) from None
        raise RuntimeError(f'Discord HTTP {e.code}') from None
    except OSError:
        raise RuntimeError('Discord network error') from None


class RateLimited(Exception):
    pass


class Incidents:
    def __init__(self, db, environment, deliver):
        self.db, self.env, self.deliver = db, environment, deliver
        db.execute('CREATE TABLE IF NOT EXISTS incidents (key TEXT PRIMARY KEY, firing INTEGER NOT NULL, occurrence TEXT NOT NULL)')
        db.execute('CREATE TABLE IF NOT EXISTS throttle (id INTEGER PRIMARY KEY, until REAL NOT NULL)')

    def transition(self, key, firing, occurrence, description):
        previous = self.db.execute('SELECT firing, occurrence FROM incidents WHERE key=?', (key,)).fetchone()
        if previous and occurrence and previous[1] > occurrence:
            return
        if previous and occurrence and previous == (0, occurrence):
            return  # A delayed repeat cannot reopen an already resolved occurrence.
        if (previous and bool(previous[0]) == firing) or (not previous and not firing):
            if occurrence and (not previous or previous[1] != occurrence):
                with self.db:
                    self.db.execute('INSERT OR REPLACE INTO incidents VALUES (?,?,?)', (key, int(firing), occurrence))
            return
        limit = self.db.execute('SELECT until FROM throttle WHERE id=1').fetchone()
        if limit and time.time() < limit[0]:
            raise RuntimeError('Discord retry pending')
        title = ('[Staging] ' if self.env == 'staging' else '') + ('Incident opened' if firing else 'Recovered') + ' - ' + key
        try:
            self.deliver(title, description, firing)
        except RateLimited as e:
            with self.db:
                self.db.execute('INSERT OR REPLACE INTO throttle VALUES (1,?)', (time.time() + max(1, e.args[0]),))
            raise RuntimeError('Discord rate limited') from None
        with self.db:
            self.db.execute('INSERT OR REPLACE INTO incidents VALUES (?,?,?)', (key, int(firing), occurrence))

    def receive(self, payload):
        for alert in payload['alerts']:
            labels = alert['labels']
            if labels.get('brand') != 'cheapestgo' or labels.get('environment') != self.env:
                continue
            name = labels.get('alertname')
            if name == 'CheapestGoServerErrors':
                key = 'API server errors'
            elif name == 'CheapestGoSupplierFailures' and labels.get('provider') in PROVIDERS:
                key = labels['provider'] + ' service failures'
            else:
                continue
            status = alert['status']
            if status not in ('firing', 'resolved'):
                raise ValueError('Unexpected status')
            occurrence = datetime.fromisoformat(alert['startsAt'].replace('Z', '+00:00')).astimezone(timezone.utc).isoformat(timespec='microseconds')
            text = 'Repeated failures exceeded the monitoring threshold.' if status == 'firing' else 'The error count is below the alert threshold.'
            self.transition(key, status == 'firing', occurrence, text)


def serve(incidents):
    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            if self.path != '/alerts':
                return self.send_error(404)
            try:
                size = int(self.headers.get('Content-Length', 0))
                if not 0 < size <= 65536:
                    return self.send_error(413)
                incidents.receive(json.loads(self.rfile.read(size)))
            except (ValueError, KeyError, TypeError):
                return self.send_error(400)
            except (RuntimeError, sqlite3.Error):
                return self.send_error(503)
            self.send_response(204)
            self.end_headers()
    HTTPServer(('0.0.0.0', 8080), Handler).serve_forever()


def healthy(check):
    url, expected = check
    try:
        with http.open(Request(url, headers={'User-Agent': 'CheapestGo-Availability/1.0'}), timeout=6) as r:
            if r.status != 200:
                return False
            if expected in ('ok', 'ready'):
                return json.loads(r.read(8192)).get('status') == expected
            return r.headers.get_content_type() == 'text/html' and expected in r.read(262144).lower()
    except (ValueError, OSError, AttributeError):
        return False


def probe(incidents):
    site, staff = ENVS[incidents.env]
    checks = {'storefront': (site + '/', b'cheapestgo'), 'API': (site + '/api/v2/health', 'ok'),
              'database readiness': (site + '/api/v2/health/ready', 'ready'), 'staff sign-in': (staff + '/login', b'cheapestgo')}
    with ThreadPoolExecutor(max_workers=len(checks)) as pool:
        failed = [key for key, ok in zip(checks, pool.map(healthy, checks.values())) if not ok]
    return failed


def probe_loop(incidents):
    failures = 0
    while True:
        failed = probe(incidents)
        failures = failures + 1 if failed else 0
        if not failed or failures >= 2:
            try:
                incidents.transition('Public availability', bool(failed), '', 'Unreachable: ' + ', '.join(failed) if failed else 'All four public checks passed.')
            except RuntimeError as e:
                print(str(e), file=sys.stderr, flush=True)
        time.sleep(30)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('mode', choices=['receive', 'probe', 'smoke'])
    mode = parser.parse_args().mode
    env = os.environ['DISCORD_ENVIRONMENT']
    if env not in ENVS:
        raise ValueError('Set DISCORD_ENVIRONMENT to staging or production')
    if mode == 'smoke':
        for channel, path in [('bookings', '/bookings'), ('chats', '/support'), ('errors', '/login')]:
            post(*credentials(channel), f'[{env} TEST] {channel} delivery', f'Synthetic notification. [Open staff console]({ENVS[env][1]}{path})', channel != 'bookings')
        return
    url, role = credentials('errors')
    incidents = Incidents(sqlite3.connect('/state/incidents.sqlite'), env, lambda title, text, urgent: post(url, role, title, text, urgent))
    (serve if mode == 'receive' else probe_loop)(incidents)


if __name__ == '__main__':
    main()
