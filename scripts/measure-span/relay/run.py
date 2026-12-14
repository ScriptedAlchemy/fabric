#!/usr/bin/env python3
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import shlex
import subprocess
import sys


def finish(process):
    if not process.stdin.closed:
        process.stdin.close()
    return process.wait()


def main():
    parser = argparse.ArgumentParser(description='Run a three-host Span relay measurement under the lab guards')
    parser.add_argument('--helper-directory', type=Path, required=True)
    parser.add_argument('--topology', type=Path, required=True)
    parser.add_argument('--label', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    topology = json.loads(args.topology.read_text())
    caller, origin, peer = (topology[role] for role in ('caller', 'origin', 'peer'))
    if len({host['ssh'] for host in (caller, origin, peer)}) != 3:
        parser.error('the caller and both guest providers need separate SSH hosts')
    if any(not re.fullmatch(r'[A-Za-z0-9.-]+', host['ssh']) for host in (caller, origin, peer)):
        parser.error('invalid SSH host')
    if any(not re.fullmatch(r'b2c-[A-Za-z0-9.-]+', host['tag']) for host in (caller, origin, peer)):
        parser.error('all host tags must begin with b2c- and use only letters, numbers, dots or hyphens')
    if not re.fullmatch(r'[A-Za-z0-9.-]+', args.label):
        parser.error('invalid guard label')

    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    if not command:
        parser.error('pass the measurement command after --')

    def probe(host):
        sample = shlex.join(['scripts/measure-span/relay/snapshot.mjs', *host['interfaces']])
        command = f'cd fabric-hw/{host["tag"]} && exec "$HOME/fabric-hw/node/bin/node" {sample}'
        invocation = [args.helper_directory / 'hssh', host['ssh'], command]
        return json.loads(subprocess.run(invocation, capture_output=True, text=True, check=True).stdout)

    def check_preflight(samples):
        if float(samples['caller']['load'].split()[0]) > 10 or samples['caller']['availableKiB'] < 30 * 1024**2:
            raise RuntimeError('Acer requires load at most 10 and at least 30 GiB available')
        for role in ('origin', 'peer'):
            if samples[role]['availableKiB'] < 24 * 1024**2 or samples[role]['diskAvailableGiB'] < 60:
                raise RuntimeError(f'{role} requires 24 GiB available RAM and 60 GiB free disk')

    with args.output.open('x') as output, ThreadPoolExecutor(max_workers=3) as probes:
        def scan(roles):
            return dict(zip(roles, probes.map(probe, (topology[role] for role in roles))))

        def record(line):
            output.write(line)
            output.flush()
            print(line, end='', flush=True)

        preflight = scan(('caller', 'origin', 'peer'))
        record(json.dumps({'preflight': preflight}) + '\n')
        check_preflight(preflight)
        options = dict(stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        run = [args.helper_directory / 'host-run', caller['ssh'], caller['tag'], '--timed', args.label, '--',
               'bash', '-c', 'echo HELD; IFS= read -r gate && test "$gate" = GO && exec ' + shlex.join(command)]
        with subprocess.Popen(run, **options) as measured:
            try:
                if measured.stdout.readline().strip() != 'HELD':
                    raise RuntimeError('Acer timing guard did not start')
                record(json.dumps({'guard': {'host': caller['ssh'], 'at': datetime.now(timezone.utc).isoformat(), 'label': args.label}}) + '\n')
                pair = [args.helper_directory / 'timed-pair', origin['ssh'], origin['tag'], peer['ssh'], args.label, '--',
                        'sh', '-c', 'echo HELD; cat >/dev/null']
                with subprocess.Popen(pair, **options) as held:
                    try:
                        if held.stdout.readline().strip() != 'HELD':
                            raise RuntimeError('Guest host timing guards did not start')
                        record(json.dumps({'guard': {'hosts': [origin['ssh'], peer['ssh']],
                                                     'at': datetime.now(timezone.utc).isoformat(), 'label': args.label}}) + '\n')
                        print('GO', file=measured.stdin, flush=True)
                        for line in measured.stdout:
                            if 'snapshot' in json.loads(line):
                                print(json.dumps(scan(('origin', 'peer'))), file=measured.stdin, flush=True)
                            else:
                                record(line)
                    finally:
                        try:
                            status = finish(measured)
                        finally:
                            paired_status = finish(held)
            finally:
                if not measured.stdin.closed:
                    finish(measured)
        return status or paired_status


if __name__ == '__main__':
    sys.exit(main())
