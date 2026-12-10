"""Collect a fixed set of Linux, Docker and PostgreSQL measurements once. No listener."""
import http.client
import json
import os
from pathlib import Path
import re
import ssl
import subprocess
import time


def command(args, timeout=4):
    return subprocess.run(args, capture_output=True, text=True, check=True, timeout=timeout).stdout


def collect():
    metrics = {}
    timestamp = str(time.time_ns())

    boot = next(line.split()[1] for line in Path('/proc/stat').read_text().splitlines() if line.startswith('btime '))

    def measure(name, number, **labels):
        counter = name in ('host_cpu_seconds', 'host_network_bytes')
        kind = 'sum' if counter else 'gauge'
        metric = metrics.setdefault(name, {'name': 'cheapestgo_'+name, kind: {'dataPoints': []}})
        point = {'timeUnixNano': timestamp, 'asDouble': float(number), 'attributes': [
            {'key': k, 'value': {'stringValue': v}} for k, v in labels.items()]}
        if counter:
            metric[kind].update(isMonotonic=True, aggregationTemporality=2)
            point['startTimeUnixNano'] = str(int(boot)*10**9)
        metric[kind]['dataPoints'].append(point)

    stat = Path('/proc/stat').read_text().splitlines()[0].split()[1:9]
    for mode, ticks in zip(('user', 'nice', 'system', 'idle', 'iowait', 'irq', 'softirq', 'steal'), stat):
        measure('host_cpu_seconds', int(ticks)/os.sysconf('SC_CLK_TCK'), mode=mode)
    memory = dict(line.split(':', 1) for line in Path('/proc/meminfo').read_text().splitlines())
    for key in ['MemTotal', 'MemAvailable']:
        measure('host_memory_bytes', int(memory[key].split()[0])*1024, kind=key)
    for path in filter(None, os.getenv('MONITOR_FILESYSTEMS', '/').split(',')):
        fs = os.statvfs(path)
        measure('host_disk_bytes', fs.f_blocks*fs.f_frsize, mount=path, kind='total')
        measure('host_disk_bytes', fs.f_bavail*fs.f_frsize, mount=path, kind='available')
    interfaces = set(os.getenv('MONITOR_INTERFACES', '').split(','))
    if interfaces == {''}:
        interfaces = {r.split()[0] for r in Path('/proc/net/route').read_text().splitlines()[1:] if r.split()[1] == '00000000'}
    for line in Path('/proc/net/dev').read_text().splitlines()[2:]:
        name, counters = line.split(':')
        if name.strip() in interfaces:
            for direction, value in [('receive', counters.split()[0]), ('transmit', counters.split()[8])]:
                measure('host_network_bytes', int(value), interface=name.strip(), direction=direction)

    names = os.environ['MONITOR_CONTAINERS'].split(',')
    if len(names) > 32 or not all(re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}', n) for n in names):
        raise ValueError('Specify 1 to 32 explicit Docker container names')
    try:
        listing = command(['docker', 'ps', '-a', '--format', '{{.Names}}\t{{.State}}'])
        states = dict(line.split('\t') for line in listing.splitlines())
        running = []
        for name in names:
            state = states.get(name, 'missing')
            for possible in ('created', 'running', 'paused', 'restarting', 'exited', 'removing', 'dead', 'missing'):
                measure('container_state', int(state == possible), container=name, state=possible)
            measure('container_running', int(state == 'running'), container=name)
            if state == 'running':
                running.append(name)
        if running:
            rows = command(['docker', 'stats', '--no-stream', '--format', '{{json .}}', *running], timeout=6)
            for line in rows.splitlines():
                row = json.loads(line)
                measure('container_cpu_percent', float(row['CPUPerc'].rstrip('%')), container=row['Name'])
                measure('container_memory_percent', float(row['MemPerc'].rstrip('%')), container=row['Name'])
        measure('docker_collection_up', 1)
    except (OSError, ValueError, subprocess.SubprocessError):
        measure('docker_collection_up', 0)

    started = time.monotonic()
    environment = os.getenv('MONITOR_ENVIRONMENT', 'unknown')
    try:
        connections = command(['psql', '-XAtqw', '-v', 'ON_ERROR_STOP=1', '-c', 'SELECT count(*) FROM pg_catalog.pg_stat_activity'], timeout=3)
        measure('database_connections', int(connections.strip()))
        measure('database_available', 1, environment=environment)
    except (OSError, ValueError, subprocess.SubprocessError):
        measure('database_available', 0, environment=environment)
    measure('database_probe_seconds', time.monotonic()-started)
    return list(metrics.values())


def main():
    keys = Path(os.environ['MONITOR_CLIENT_DIR'])
    tls = ssl.create_default_context(cafile=str(keys/'ca.pem'))
    tls.load_cert_chain(keys/'cert.pem', keys/'key.pem')
    conn = http.client.HTTPSConnection('localhost', int(os.getenv('OTLP_PORT', '14318')), timeout=4, context=tls)
    host = os.environ['MONITOR_HOST_ID']
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}', host):
        raise ValueError('Invalid MONITOR_HOST_ID')
    resource = {'attributes': [{'key': 'service.name', 'value': {'stringValue': 'cheapestgo-infrastructure'}},
                               {'key': 'service.instance.id', 'value': {'stringValue': host}}]}
    payload = {'resourceMetrics': [{'resource': resource, 'scopeMetrics': [{'scope': {'name': 'host'}, 'metrics': collect()}]}]}
    conn.request('POST', '/v1/metrics', json.dumps(payload), {'Content-Type': 'application/json'})
    res = conn.getresponse()
    if res.status != 200 or int(json.loads(res.read() or '{}').get('partialSuccess', {}).get('rejectedDataPoints', 0)):
        raise RuntimeError('Infrastructure measurements rejected')


if __name__ == '__main__':
    main()
