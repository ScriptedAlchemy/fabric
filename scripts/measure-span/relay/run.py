#!/usr/bin/env python3
import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shlex
import signal
import subprocess
import sys
from uuid import uuid4


def finish(process, *, waiting_for_guard=False):
    if waiting_for_guard and process.poll() is None:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    if not process.stdin.closed:
        process.stdin.close()
    process.stdin = None
    process.communicate()
    return process.returncode


def main():
    parser = argparse.ArgumentParser(description='Run a three-host Span relay measurement under the lab guards')
    parser.add_argument('--helper-directory', type=Path, required=True)
    parser.add_argument('--topology', type=Path, required=True)
    parser.add_argument('--label', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    helpers = args.helper_directory.resolve()
    topology = json.loads(args.topology.read_text())
    caller, origin, peer = (topology[role] for role in ('caller', 'origin', 'peer'))
    if len({host['ssh'] for host in (caller, origin, peer)}) != 3:
        parser.error('the caller and both guest providers need separate SSH hosts')
    if any(not re.fullmatch(r'[A-Za-z0-9.-]+', host['ssh']) for host in (caller, origin, peer)):
        parser.error('invalid SSH host')
    if any(not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*', host['tag']) for host in (caller, origin, peer)):
        parser.error('invalid host tag')
    if any(not host.get('checkout') for host in (caller, origin, peer)):
        parser.error('each host needs a checkout path')
    if not re.fullmatch(r'[A-Za-z0-9.-]+', args.label):
        parser.error('invalid guard label')

    command = args.command[1:] if args.command[:1] == ['--'] else args.command
    if command[:2] != ['node', 'scripts/measure-span/relay/measure.mjs']:
        parser.error('pass node scripts/measure-span/relay/measure.mjs and its arguments after --')

    def remote_node(host, script, arguments):
        invocation = shlex.join([f'scripts/measure-span/relay/{script}.mjs', *arguments])
        checkout = shlex.quote(host['checkout'])
        node = shlex.quote(host.get('node', 'node'))
        return [helpers / 'hssh', host['ssh'], f'cd -- {checkout} && '
                f'export FABRIC_HOME="$PWD/home" && exec {node} {invocation}']

    def probe(host):
        invocation = remote_node(host, 'snapshot', host['interfaces'])
        return json.loads(subprocess.run(invocation, stdout=subprocess.PIPE, text=True, check=True).stdout)

    def check_preflight(samples):
        if float(samples['caller']['load'].split()[0]) > 10 or samples['caller']['availableKiB'] < 30 * 1024**2:
            raise RuntimeError('Caller requires load at most 10 and at least 30 GiB available')
        for role in ('origin', 'peer'):
            if samples[role]['availableKiB'] < 24 * 1024**2 or samples[role]['diskAvailableGiB'] < 60:
                raise RuntimeError(f'{role} requires 24 GiB available RAM and 60 GiB free disk')

    options = dict(stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, start_new_session=True)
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
        name = 'relay-archive-' + uuid4().hex
        with subprocess.Popen(remote_node(origin, 'publish', command[2:]), **options) as publication:
            try:
                request = {'name': name, 'topology': {'origin': origin, 'archiveSha256': topology.get('archiveSha256')}}
                print(json.dumps(request), file=publication.stdin, flush=True)
                line = publication.stdout.readline()
                if not line:
                    raise RuntimeError('Origin archive publication preflight failed')
                archive = json.loads(line)['archiveInput']
                if archive is not None and archive['name'] != name:
                    raise RuntimeError('Origin archive publication did not match this invocation')

                def check_publication():
                    if archive is not None and publication.poll() is not None:
                        raise RuntimeError('Origin archive publication ended before measurement finished')

                check_publication()
                if archive is not None:
                    command = ['env', 'FABRIC_RELAY_ARCHIVE=' + name, *command]
                status = measure(command, archive, check_publication, helpers, caller, origin, peer, args.label, scan, record, options)
            finally:
                publication_status = finish(publication)
        return status or publication_status


def measure(command, archive, check_publication, helpers, caller, origin, peer, label, scan, record, options):
    run = [helpers / 'host-run', caller['ssh'], caller['tag'], '--timed', label, '--',
           'bash', '-c', 'echo HELD; IFS= read -r gate && test "$gate" = GO && exec ' + shlex.join(command)]
    with subprocess.Popen(run, **options) as measured:
        caller_held = False
        try:
            if measured.stdout.readline().strip() != 'HELD':
                raise RuntimeError('Caller timing guard did not start')
            caller_held = True
            record(json.dumps({'guard': {'host': caller['ssh'], 'at': datetime.now(timezone.utc).isoformat(), 'label': label}}) + '\n')
            pair = [helpers / 'timed-pair', origin['ssh'], origin['tag'], peer['ssh'], label, '--',
                    'sh', '-c', 'echo HELD; cat >/dev/null']
            with subprocess.Popen(pair, **options) as held:
                pair_held = False
                try:
                    if held.stdout.readline().strip() != 'HELD':
                        raise RuntimeError('Guest host timing guards did not start')
                    pair_held = True
                    record(json.dumps({'guard': {'hosts': [origin['ssh'], peer['ssh']],
                                                 'at': datetime.now(timezone.utc).isoformat(), 'label': label}}) + '\n')
                    check_publication()
                    print('GO', file=measured.stdin, flush=True)
                    if archive is not None:
                        print(json.dumps(archive), file=measured.stdin, flush=True)
                    for line in measured.stdout:
                        if 'snapshot' in json.loads(line):
                            check_publication()
                            print(json.dumps(scan(('origin', 'peer'))), file=measured.stdin, flush=True)
                        else:
                            record(line)
                finally:
                    try:
                        status = finish(measured)
                    finally:
                        paired_status = finish(held, waiting_for_guard=not pair_held)
        finally:
            if measured.stdin is not None:
                finish(measured, waiting_for_guard=not caller_held)
    check_publication()
    return status or paired_status


if __name__ == '__main__':
    def interrupt(signum, _frame):
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        raise KeyboardInterrupt

    signal.signal(signal.SIGINT, interrupt)
    signal.signal(signal.SIGTERM, interrupt)
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
