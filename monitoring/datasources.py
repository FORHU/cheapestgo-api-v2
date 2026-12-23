"""Render Grafana secureJsonData without placing PEM keys in Compose environment or Git."""
import json
import os
from pathlib import Path
import sys


def render(directory):
    sources = []
    files = {'tlsCACert': 'ca.pem', 'tlsClientCert': 'cert.pem', 'tlsClientKey': 'key.pem'}
    tls = {field: (directory/name).read_text() for field, name in files.items()}
    for kind, port in [('prometheus', 9090), ('loki', 3100), ('tempo', 3200)]:
        options = {'tlsAuth': True, 'tlsAuthWithCACert': True}
        if kind == 'loki':
            options['derivedFields'] = [{'name': 'TraceID', 'matcherType': 'label', 'matcherRegex': '^trace_id$',
                                         'datasourceUid': 'tempo', 'url': '$${__value.raw}'}]
        if kind == 'prometheus':
            options['exemplarTraceIdDestinations'] = [{'name': 'trace_id', 'datasourceUid': 'tempo'}]
        sources.append({'uid': kind, 'name': kind.capitalize(), 'type': kind, 'access': 'proxy',
                        'url': f'https://{kind}:{port}', 'isDefault': kind == 'prometheus', 'editable': False,
                        'jsonData': options, 'secureJsonData': tls})
    target = directory/'datasources.yml'
    temporary = directory/'datasources.tmp'
    with open(temporary, 'x', opener=lambda path, flags: os.open(path, flags, 0o600)) as file:
        json.dump({'apiVersion': 1, 'datasources': sources}, file, indent=2)
    os.chown(temporary, 0, 19091)
    temporary.chmod(0o640)
    temporary.replace(target)


if __name__ == '__main__':
    render(Path(sys.argv[1])/'grafana')
