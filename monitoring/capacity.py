"""Replay the pilot's bounded health-request signal mix against a disposable Compose stack."""
import http.client
import json
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import time

services = {'prometheus': '/prometheus', 'loki': '/loki', 'tempo': '/var/tempo',
            'grafana': '/var/lib/grafana', 'alertmanager': '/alertmanager'}
compose = ['docker', 'compose', '-f', str(Path(__file__).with_name('compose.yml'))]


def footprint():
    return {name: int(subprocess.check_output([*compose, 'exec', '-T', name, 'du', '-sk', path]).split()[0])
            for name, path in services.items()}


def main():
    keys = Path(os.environ['MONITOR_KEYS'])/'api'
    tls = ssl.create_default_context(cafile=str(keys/'ca.pem'))
    tls.load_cert_chain(keys/'cert.pem', keys/'key.pem')
    connection = http.client.HTTPSConnection('localhost', int(os.getenv('OTLP_PORT', '14318')), context=tls, timeout=5)
    service = {'attributes': [{'key': 'service.name', 'value': {'stringValue': 'capacity-pilot'}}]}
    before = footprint()
    start = time.time_ns()
    count = 0
    for _ in range(60):
        logs, spans = [], []
        for _ in range(20):
            count += 1
            end = time.time_ns()
            identity = {'traceId': secrets.token_hex(16), 'spanId': secrets.token_hex(8)}
            attributes = [{'key': 'request.id', 'value': {'stringValue': secrets.token_hex(16)}}]
            logs.append(dict(identity, timeUnixNano=str(end), severityNumber=9, body={'stringValue': 'api.health'}, attributes=attributes))
            spans.append(dict(identity, startTimeUnixNano=str(end-100000), endTimeUnixNano=str(end), name='GET /api/v2/health', attributes=attributes))
        scope = {'scope': {'name': 'capacity'}}
        metrics = [{'name': 'capacity_requests', 'sum': {'aggregationTemporality': 2, 'isMonotonic': True,
                    'dataPoints': [{'startTimeUnixNano': str(start), 'timeUnixNano': str(end), 'asInt': str(count)}]}}]
        for signal, group, items in [('logs', 'logRecords', logs), ('traces', 'spans', spans), ('metrics', 'metrics', metrics)]:
            plural = 'Spans' if signal == 'traces' else signal.title()
            body = {'resource'+plural: [{'resource': service, 'scope'+plural: [dict(scope, **{group: items})]}]}
            connection.request('POST', '/v1/'+signal, json.dumps(body), {'Content-Type': 'application/json'})
            response = connection.getresponse()
            result = json.loads(response.read() or '{}')
            if response.status != 200 or any(result.get('partialSuccess', {}).values()):
                raise RuntimeError(f'{signal} rejected, status={response.status}')
        time.sleep(1)
    time.sleep(20)
    for endpoint in ['https://loki:3100/flush', 'https://tempo:3200/flush']:
        subprocess.run([*compose, 'exec', '-T', 'grafana', 'curl', '-fsS', '-X', 'POST', '--cacert', '/tls/ca.pem',
                        '--cert', '/tls/cert.pem', '--key', '/tls/key.pem', endpoint], check=True, stdout=subprocess.DEVNULL)
    time.sleep(10)
    after = footprint()
    print(json.dumps({'requests': count, 'before_KiB': before, 'after_KiB': after,
                      'delta_KiB': {s: after[s]-before[s] for s in services}}, indent=2))


if __name__ == '__main__':
    main()
