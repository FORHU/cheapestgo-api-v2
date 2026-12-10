"""Create a new private monitoring PKI on Linux. Run as root, outside the checkout."""
import os
from pathlib import Path
import secrets
import re
import subprocess
import sys
from datasources import render


def provision(root):
    private_name = os.getenv('MONITOR_PRIVATE_DNS')
    if private_name and (len(private_name) > 253 or not all(re.fullmatch(r'[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?', part) for part in private_name.split('.'))):
        raise ValueError('Invalid monitoring private DNS name')
    os.umask(0o077)
    root.mkdir(mode=0o700, parents=True, exist_ok=False)
    ca = root / 'authority'
    ca.mkdir()

    def openssl(*args):
        subprocess.run(['openssl', *args], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    openssl('req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-days', '365', '-subj', '/CN=CheapestGo monitoring CA',
            '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-keyout', ca/'key.pem', '-out', ca/'ca.pem')
    for name in ['collector', 'prometheus', 'loki', 'tempo', 'alertmanager', 'grafana', 'monitoring-reader', 'api', 'observer', 'cheapestgo-web', 'airanggo-web', 'staff-web']:
        directory = root / name
        directory.mkdir()
        openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN='+name,
                '-keyout', directory/'key.pem', '-out', ca/'request.csr')
        extensions = 'extendedKeyUsage=clientAuth\n'
        if name in ('collector', 'prometheus', 'loki', 'tempo', 'alertmanager', 'grafana', 'monitoring-reader'):
            extensions = 'extendedKeyUsage=serverAuth,clientAuth\nsubjectAltName=DNS:'+name
            if private_name and name in ['monitoring-reader', 'collector']:
                extensions += ',DNS:' + private_name
            if name in ['grafana', 'collector']:
                extensions += ',DNS:localhost,IP:127.0.0.1'
        (ca/'extensions').write_text('basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n'+extensions+'\n')
        openssl('x509', '-req', '-in', ca/'request.csr', '-CA', ca/'ca.pem', '-CAkey', ca/'key.pem',
                '-CAcreateserial', '-days', '90', '-extfile', ca/'extensions', '-out', directory/'cert.pem')
        (directory/'ca.pem').write_bytes((ca/'ca.pem').read_bytes())
        if name == 'grafana':
            (directory/'admin-password').write_text(secrets.token_urlsafe(36))
        for path in [directory, *directory.iterdir()]:
            os.chown(path, 0, 19091)
            path.chmod(0o750 if path.is_dir() else 0o640)


if __name__ == '__main__':
    root = Path(sys.argv[1]).resolve()
    provision(root)
    render(root/'grafana')
