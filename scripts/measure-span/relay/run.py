#!/usr/bin/env python3
import argparse
from datetime import datetime, timezone
import inspect
import json
from pathlib import Path
import shutil
import socket
import subprocess
import sys


def host_sample(interfaces):
    mem = Path('/proc/meminfo').read_text().splitlines()
    free = next(int(line.split()[1]) for line in mem if line.startswith('MemAvailable:'))
    counters = ('rx_bytes', 'tx_bytes', 'rx_dropped', 'tx_dropped')
    return {
        'at': datetime.now(timezone.utc).isoformat(),
        'host': socket.gethostname(),
        'availableKiB': free,
        'diskAvailableGiB': shutil.disk_usage(Path.home()).free / 1024**3,
        'load': Path('/proc/loadavg').read_text().strip(),
        'cpu': Path('/proc/stat').read_text().splitlines()[0],
        'cpuPressure': Path('/proc/pressure/cpu').read_text().strip(),
        'interfaces': {name: {key: int(Path(f'/sys/class/net/{name}/statistics/{key}').read_text())
                              for key in counters} for name in interfaces},
    }


def main():
    parser = argparse.ArgumentParser(description='Run the Span relay measurements inside the lab timing window')
    parser.add_argument('--helper-directory', type=Path, required=True)
    parser.add_argument('--tag', required=True)
    parser.add_argument('--caller', required=True)
    parser.add_argument('--peer', required=True)
    parser.add_argument('--peer-interface', action='append', default=[])
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    script = ('import json, shutil, socket, sys\nfrom datetime import datetime, timezone\nfrom pathlib import Path\n'
              + inspect.getsource(host_sample) + '\nprint(json.dumps(host_sample(sys.argv[1:])))\n')
    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    if not command:
        parser.error('pass the measurement command after --')
    run = [args.helper_directory / 'timed-pair', args.caller, args.tag, args.peer, args.tag, '--', *command]
    with args.output.open('x') as output, subprocess.Popen(run, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as process:
        try:
            for line in process.stdout:
                output.write(line)
                output.flush()
                event = json.loads(line)
                if 'snapshot' in event:
                    peer = subprocess.run([args.helper_directory / 'hssh', args.peer, 'python3', '-', *args.peer_interface],
                                          input=script, capture_output=True, text=True, check=True)
                    print(json.dumps({'peer': json.loads(peer.stdout)}), file=process.stdin, flush=True)
                else:
                    print(line, end='', flush=True)
        finally:
            process.stdin.close()
        return process.wait()


if __name__ == '__main__':
    sys.exit(main())
