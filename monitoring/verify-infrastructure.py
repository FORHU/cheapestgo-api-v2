"""Verify the samples from running and stopped test dependencies through Grafana."""
import base64
import json
import os
from pathlib import Path
import ssl
import sys
import time
import urllib.parse
import urllib.request


def verify(expected):
    keys = Path(os.environ['MONITOR_KEYS'])/'grafana'
    ctx = ssl.create_default_context(cafile=str(keys/'ca.pem'))
    auth = base64.b64encode(b'admin:'+(keys/'admin-password').read_bytes().strip()).decode()
    endpoint = os.getenv('GRAFANA_URL', 'https://localhost:13000')+'/api/datasources/proxy/uid/prometheus/api/v1/query?'
    instance = os.environ['MONITOR_HOST_ID']
    def values(metric, labels=''):
        expr = f'cheapestgo_{metric}{{instance="{instance}"{labels}}}'
        req = urllib.request.Request(endpoint+urllib.parse.urlencode({'query': expr}), headers={'Authorization': 'Basic '+auth})
        with urllib.request.urlopen(req, context=ctx, timeout=5) as res:
            return [float(row['value'][1]) for row in json.load(res)['data']['result']]

    for _ in range(20):
        if values('database_available') == [expected] and values('container_running', ',container="'+os.environ['TEST_DB_CONTAINER']+'"') == [expected]:
            break
        time.sleep(1)
    else:
        raise AssertionError('Expected database and container state did not reach Prometheus')
    for name in ['host_cpu_seconds_total', 'host_memory_bytes', 'host_disk_bytes', 'host_network_bytes_total', 'database_probe_seconds']:
        assert values(name), name
    if expected:
        assert max(values('database_connections')) >= 1
        assert values('container_cpu_percent') and values('container_memory_percent')
    print(f'Grafana verified host and container measurements and database availability={expected}')


if __name__ == '__main__':
    verify(int(sys.argv[1]))
