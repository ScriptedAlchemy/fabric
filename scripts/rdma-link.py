"""Connect two private UNIX page streams over a dedicated RoCE link."""
import argparse
import ipaddress
import os
import selectors
import shlex
import subprocess
import sys
import time


def start(host, command, master):
    ssh = ["ssh", "-T", "-o", "BatchMode=yes"]
    if master:
        ssh.extend(["-S", master])
    return subprocess.Popen([*ssh, "--", host, shlex.join(command)],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE)


def exchange(processes, addresses):
    with selectors.DefaultSelector() as select:
        for i, process in enumerate(processes):
            select.register(process.stdout, selectors.EVENT_READ, i)
        coordinates = [b"", b""]
        deadline = time.monotonic() + 30
        while select.get_map():
            events = select.select(max(0, deadline - time.monotonic()))
            if not events:
                raise TimeoutError("Timed out receiving RDMA queue coordinates over SSH")
            for key, _ in events:
                i = key.data
                chunk = os.read(key.fileobj.fileno(), 256)
                if not chunk:
                    raise RuntimeError("RDMA peer exited during setup")
                coordinates[i] += chunk
                if len(coordinates[i]) > 128:
                    raise ValueError("Invalid RDMA queue record")
                if coordinates[i].endswith(b"\n"):
                    qpn, seq, mtu, gid = coordinates[i].decode().strip().split()
                    ip = ipaddress.IPv6Address(gid)
                    if not (0 < int(qpn) < 2**24 and 0 <= int(seq) < 2**24 and
                            1 <= int(mtu) <= 5 and (ip.ipv4_mapped or ip) == ipaddress.ip_address(addresses[i])):
                        raise ValueError("Unexpected peer GID, queue or MTU")
                    select.unregister(key.fileobj)
        for i, process in enumerate(processes):
            process.stdin.write(coordinates[1-i])
            process.stdin.flush()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for role in ("primary", "secondary"):
        parser.add_argument("--" + role, required=True, nargs=6,
                            metavar=("SSH_HOST", "BINARY", "SOCKET", "DEVICE", "GID_INDEX", "LINK_IP"))
        parser.add_argument("--" + role + "-port", type=int, default=1)
        parser.add_argument("--" + role + "-master")
    parser.add_argument("--poll-us", type=int, choices=range(101), metavar="0..100", default=0)
    args = parser.parse_args()
    processes = []
    try:
        addresses = []
        for role, attr in [("listen", "primary"), ("connect", "secondary")]:
            host, binary, socket, dev, gid, address = getattr(args, attr)
            addresses.append(address)
            command = [binary, role, socket, dev, str(getattr(args, attr + "_port")), gid]
            if args.poll_us:
                command.append(str(args.poll_us))
            process = start(host, command, getattr(args, attr + "_master"))
            processes.append(process)
        exchange(processes, addresses)
        with selectors.DefaultSelector() as select:
            for process in processes:
                select.register(process.stdout, selectors.EVENT_READ, process)
            while select.get_map():
                for key, _ in select.select():
                    if os.read(key.fileobj.fileno(), 256) or key.data.wait() != 0:
                        raise RuntimeError("RDMA endpoint failed")
                    select.unregister(key.fileobj)
    finally:
        for process in processes:
            process.stdin.close()
            if process.poll() is None:
                process.terminate()
        for process in processes:
            process.wait()
            process.stdout.close()


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError) as error:
        sys.exit(str(error))
