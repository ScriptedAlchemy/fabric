#!/usr/bin/env python3
"""Run a command or a session in one Linux guest across two ARM64 KVM members."""
import argparse
import asyncio
import ipaddress
from contextlib import AsyncExitStack
import json
import math
from pathlib import Path
import re
import secrets
import shlex
import signal
import struct
import sys
import tempfile


def member_args(parser):
    for role in ("primary", "peer"):
        parser.add_argument(f"--{role}", required=True, help="OpenSSH on a trusted host")
        parser.add_argument(f"--{role}-workdir", required=True, help="remote absolute backend directory")
        parser.add_argument(f"--{role}-mib", type=int, default=128)
        parser.add_argument(f"--{role}-cpus", type=int, default=1)


def options():
    parser = argparse.ArgumentParser(description=__doc__)
    member_args(parser)
    parser.add_argument("--image", required=True, help="patched Linux Image on the primary")
    parser.add_argument("--initrd", required=True, help="shell initramfs on the primary")
    parser.add_argument("--member-prefix", default="", help="trusted remote supervisor argv before python3")
    parser.add_argument("--reserve-mib", type=int, default=4096,
                        help="memory each host must have available beyond its contribution")
    parser.add_argument("--timeout", type=float, default=180, help="seconds for a command, or for a session to start")
    work = parser.add_mutually_exclusive_group(required=True)
    work.add_argument("--command", help="single-line ASCII shell command, up to 400 bytes")
    work.add_argument("--session", action="store_true",
                      help="connect stdin and stdout to the session program in the guest")
    args = parser.parse_args()
    for role in ("primary", "peer"):
        if (not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.:@%-]*", getattr(args, role))
                or not Path(getattr(args, role + "_workdir")).is_absolute()
                or not 128 <= getattr(args, role + "_mib") <= 262144
                or not 1 <= getattr(args, role + "_cpus") <= 20):
            parser.error(f"invalid {role} SSH destination, directory or sizing")
    if args.primary == args.peer:
        parser.error("provide two distinct SSH destinations")
    if not math.isfinite(args.timeout) or args.timeout <= 0:
        parser.error("timeout must be finite and positive")
    if args.reserve_mib < 0:
        parser.error("reserve must not be negative")
    if args.command is not None and not re.fullmatch(r"[ -~]{1,400}", args.command):
        parser.error("command must be a single line of up to 400 printable ASCII bytes")
    return args


async def stop(proc):
    if proc.returncode is None:
        try:
            proc.terminate()
        except ProcessLookupError:
            pass
        try:
            await asyncio.wait_for(proc.wait(), 5)
        except TimeoutError:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
            await proc.wait()


class Member:
    """One host's worker, reached over an SSH connection that carries its control lines and console."""

    def __init__(self, args, role, short, directory, nonce):
        self.args, self.role = args, role
        self.remote = f"/tmp/fc-{nonce}-{short}"
        self.sockets = [directory / f"{short}-{channel}" for channel in ("ram", "control")]

    async def start(self, cleanup):
        args, role = self.args, self.role
        work = Path(getattr(args, role + "_workdir"))
        ssh = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
               "-o", "ExitOnForwardFailure=yes", "-o", "ForwardAgent=no", "-o", "ControlPath=none",
               "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", "-o", "ConnectTimeout=10"]
        for path in self.sockets:
            ssh.extend(("-L", f"{path}:{self.remote}/{path.name.split('-', 1)[1]}"))
        # Boot on the primary alone. A session's init brings the other CPUs online once its files are unpacked.
        boot = "console=ttyAMA0 rdinit=/init panic=-1" + (" maxcpus=1" if args.session else "")
        command = [
            *shlex.split(args.member_prefix), "python3", str(work / "member.py"), self.remote,
            str(getattr(args, role + "_mib") + args.reserve_mib),
            str(work / "fabric-coherent-worker"), role, args.image, args.initrd,
            str(args.primary_mib), str(args.peer_mib), str(args.primary_cpus), str(args.peer_cpus), boot,
        ]
        self.proc = await asyncio.create_subprocess_exec(
            *ssh, getattr(args, role), shlex.join(command),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        )
        cleanup.push_async_callback(stop, self.proc)
        self.host = json.loads(await self.hear("HOST"))

    async def hear(self, kind):
        line = await self.proc.stdout.readline()
        said = re.fullmatch(rb"FABRIC_COHERENT_([A-Z]+) ([ -~]+)\n", line)
        if said and said[1] == b"REFUSED":
            raise RuntimeError(f"{self.role} host refused: {said[2].decode()}")
        if not said or said[1].decode() != kind:
            raise RuntimeError(f"{self.role} did not open coherent streams")
        return said[2]

    async def tell(self, offer):
        self.proc.stdin.write(json.dumps(offer).encode() + b"\n")
        await self.proc.stdin.drain()

    async def forwards(self, cleanup):
        await self.hear("LISTENING")
        streams = []
        for path in self.sockets:
            reader, writer = await asyncio.open_unix_connection(str(path))
            cleanup.callback(writer.close)
            streams.append((reader, writer))
        return streams


def shared_link(first, second):
    """The best pair of addresses on one subnet, or None when the hosts share no network. RoCEv2 comes before speed."""
    pairs = []
    for a in first["addresses"]:
        for b in second["addresses"]:
            network = ipaddress.ip_interface(f"{a['address']}/{a['prefix']}").network
            if a["prefix"] == b["prefix"] and a["address"] != b["address"] and ipaddress.ip_address(b["address"]) in network:
                pairs.append((a["rocev2"] and b["rocev2"], min(a["mbps"], b["mbps"]), a["address"], b["address"]))
    return max(pairs, default=None)


def shared_cores(primary, peer, args):
    """The fastest core type both hosts have enough of. Linux refuses CPUs whose features differ."""
    usable = [(kind["capacity"], midr) for midr, kind in primary["cores"].items()
              if len(kind["cpus"]) >= args.primary_cpus and len(peer["cores"].get(midr, {"cpus": []})["cpus"]) >= args.peer_cpus]
    if not usable:
        raise RuntimeError("the hosts do not share a CPU core type with enough cores for the guest")
    midr = max(usable)[1]
    return primary["cores"][midr]["cpus"], peer["cores"][midr]["cpus"]


async def join(args, primary, peer, workers, cleanup):
    """Connect the two members and describe the path their pages take."""
    first_cpus, second_cpus = shared_cores(primary.host, peer.host, args)
    link = shared_link(primary.host, peer.host)
    if link:
        _, mbps, first, second = link
        await primary.tell({"cpus": first_cpus, "link": {"address": first, "certificate": peer.host["certificate"]}})
        port = int(await primary.hear("PORT"))
        await peer.tell({"cpus": second_cpus, "link": {"address": first, "port": port, "source": second,
                                                       "certificate": primary.host["certificate"]}})
        return {"transport": "tls-tcp", "addresses": [first, second], "mbps": mbps}
    await asyncio.gather(primary.tell({"cpus": first_cpus, "link": None}), peer.tell({"cpus": second_cpus, "link": None}))
    first, second = await asyncio.gather(primary.forwards(cleanup), peer.forwards(cleanup))
    for (r1, w1), (r2, w2) in zip(first, second):
        workers.create_task(relay(r1, w2))
        workers.create_task(relay(r2, w1))
    return {"transport": "ssh-relay"}


async def relay(reader, writer):
    try:
        while block := await reader.read(65536):
            writer.write(block)
            await writer.drain()
        writer.write_eof()
    except (BrokenPipeError, ConnectionResetError) as exc:
        raise RuntimeError("coherent host stream disconnected") from exc


async def console(proc, command):
    token = "FABRIC_RESULT_" + secrets.token_hex(8)
    marker = re.compile(rb"(?:^|\n)" + token.encode() + rb"=([0-9]{1,3})\r?\n")
    line = f"{token}\n{command}\n"
    tail = b""
    sent = False
    status = None
    while block := await proc.stdout.read(65536):
        sys.stdout.buffer.write(block)
        sys.stdout.buffer.flush()
        window = tail + block
        if not sent and re.search(rb"(?:^|\n)FABRIC_COMMAND_READY\r?\n", window):
            proc.stdin.write(line.encode())
            await proc.stdin.drain()
            sent = True
        if match := marker.search(window):
            status = int(match[1])
        tail = window[-128:]
    if status is None or status > 255:
        raise RuntimeError("guest console closed before a confirmed command exit")
    return status


INPUT, OUTPUT, DIAGNOSTIC, EXIT = range(4)
RECORD = struct.Struct("<BH")
STOP_SECONDS = 60


async def session_input(guest, limit):
    loop = asyncio.get_running_loop()
    source = asyncio.StreamReader()
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(source), sys.stdin)
    while block := await source.read(4096):
        guest.write(RECORD.pack(INPUT, len(block)) + block)
        await guest.drain()
    guest.write(RECORD.pack(INPUT, 0))
    await guest.drain()
    limit.reschedule(loop.time() + STOP_SECONDS)


def emit(stream, data):
    stream.buffer.write(data)
    stream.buffer.flush()


async def session(proc, args, link, limit):
    """Copy bytes between this process and the session program, and return that program's status."""
    guest = proc.stdout
    while not (ready := re.fullmatch(rb"FABRIC_SESSION_READY ([a-f0-9]{64})\r?\n", line := await guest.readline())):
        if not line:
            raise RuntimeError("guest closed its console before the session was ready")
        emit(sys.stderr, line)
    limit.reschedule(None)
    members = [{"cpus": getattr(args, role + "_cpus"), "memoryMiB": getattr(args, role + "_mib")}
               for role in ("primary", "peer")]
    emit(sys.stdout, json.dumps({"agent": ready[1].decode(), "members": members, "link": link}).encode() + b"\n")
    sending = asyncio.create_task(session_input(proc.stdin, limit))
    try:
        while True:
            kind, size = RECORD.unpack(await guest.readexactly(RECORD.size))
            data = await guest.readexactly(size)
            if kind == EXIT and size == 1:
                break
            if kind not in (OUTPUT, DIAGNOSTIC):
                raise RuntimeError("guest console carried something other than session records")
            emit(sys.stdout if kind == OUTPUT else sys.stderr, data)
    except asyncio.IncompleteReadError as exc:
        raise RuntimeError("guest console closed before the session program's exit") from exc
    finally:
        sending.cancel()
    limit.reschedule(asyncio.get_running_loop().time() + STOP_SECONDS)
    while block := await guest.read(65536):
        emit(sys.stderr, block)
    return data[0]


async def check_worker(proc, role):
    status = await proc.wait()
    if status:
        raise RuntimeError(f"{role} coherent worker exited with status {status}")


async def run(args):
    async with AsyncExitStack() as cleanup:
        directory = Path(cleanup.enter_context(tempfile.TemporaryDirectory(prefix="fc-", dir="/tmp")))
        nonce = secrets.token_hex(12)
        async with asyncio.timeout(args.timeout) as limit:
            primary = Member(args, "primary", "a", directory, nonce)
            peer = Member(args, "peer", "b", directory, nonce)
            async with asyncio.TaskGroup() as starts:
                starts.create_task(primary.start(cleanup))
                starts.create_task(peer.start(cleanup))
            if primary.host["boot"] == peer.host["boot"]:
                raise RuntimeError("both coherent workers resolved to the same host boot")
            async with asyncio.TaskGroup() as workers:
                link = await join(args, primary, peer, workers, cleanup)
                ram = [await primary.hear("RAM"), await peer.hear("RAM")]
                if ram[0] != ram[1]:
                    raise RuntimeError("the hosts disagree about how guest memory travels")
                if ram[0] == b"rocev2":
                    link["transport"] = "rocev2"
                print(f"coherent link: {json.dumps(link)}", file=sys.stderr, flush=True)
                result = workers.create_task(session(primary.proc, args, link, limit) if args.session
                                             else console(primary.proc, args.command))
                workers.create_task(check_worker(primary.proc, "primary"))
                workers.create_task(check_worker(peer.proc, "peer"))
            return result.result()


def errors(error):
    if isinstance(error, BaseExceptionGroup):
        for cause in error.exceptions:
            yield from errors(cause)
    else:
        yield str(error) or type(error).__name__


if __name__ == "__main__":
    for signo in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(signo, lambda *_: signal.raise_signal(signal.SIGINT))
    try:
        sys.exit(asyncio.run(run(options())))
    except (OSError, RuntimeError, TimeoutError, ExceptionGroup) as error:
        for message in errors(error):
            print(f"fabric coherent: {message}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)
