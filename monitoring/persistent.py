"""Validate mounted Linux storage before starting a persistent monitoring stack."""
import json
import os
from pathlib import Path
import subprocess
import sys

# Filesystem capacity ceilings in GiB. Raise individually after a capacity review.
STORES = {'prometheus': 8, 'loki': 16, 'tempo': 8, 'grafana': 2, 'alertmanager': 1}


def output(*arguments):
    return subprocess.check_output(arguments, text=True).strip()


def encrypted_tree(device):
    if device['type'] == 'crypt':
        return True
    parents = device.get('children', [])
    return bool(parents) and all(encrypted_tree(parent) for parent in parents)


def check(root):
    devices = set()
    for store, default in STORES.items():
        path = root / store
        if path.is_symlink() or not path.is_mount():
            raise ValueError(f'{path} requires a dedicated mounted filesystem')
        source = output('findmnt', '-n', '--mountpoint', str(path), '-o', 'SOURCE')
        devicespec = path.stat().st_dev
        if devicespec in devices or not source.startswith('/dev/') or '[' in source:
            raise ValueError(f'{path} requires a unique block device')
        payload = path/'data'
        if not payload.is_dir() or payload.is_symlink() or payload.stat().st_dev != devicespec:
            raise ValueError(f'{payload} must exist on the encrypted mount')
        devices.add(devicespec)
        trees = json.loads(output('lsblk', '-sJ', '-o', 'NAME,TYPE', source))['blockdevices']
        if not trees or not all(encrypted_tree(tree) for tree in trees):
            raise ValueError(f'{path} requires a dm-crypt encrypted backing device')
        fs = os.statvfs(path)
        limit = int(os.environ.get(store.upper()+'_CAP_GIB', default)) * 1024**3
        if not 0 < fs.f_blocks * fs.f_frsize <= limit:
            raise ValueError(f'{path} exceeds its {limit}-byte cap')


if __name__ == '__main__':
    root = Path(os.environ['MONITOR_DATA']).resolve(strict=True)
    check(root)
    here = Path(__file__).resolve().parent
    files = ['-f', str(here/'compose.yml'), '-f', str(here/'persistent.yml')]
    if os.environ.get('DISCORD_SECRET_DIR'):
        files += ['-f', str(here/'discord.yml')]
    os.execvp('docker', ['docker', 'compose', *files, *sys.argv[1:]])
