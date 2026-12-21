#!/usr/bin/env python3
"""Run a command in one Linux guest across two ARM64 KVM members."""
import argparse
import asyncio
from contextlib import AsyncExitStack
import math
from pathlib import Path
import re
import secrets
import shlex
import signal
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
    parser.add_argument("--timeout", type=float, default=180)
    parser.add_argument("--command", required=True, help="single-line ASCII shell command, up to 400 bytes")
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
    if not re.fullmatch(r"[ -~]{1,400}", args.command):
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


async def member(args, role, short, directory, nonce, cleanup):
    remote = f"/tmp/fc-{nonce}-{short}"
    work = Path(getattr(args, role + "_workdir"))
    sockets = [directory / f"{short}-{channel}" for channel in ("ram", "control")]
    ssh = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
           "-o", "ExitOnForwardFailure=yes", "-o", "ForwardAgent=no", "-o", "ControlPath=none",
           "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", "-o", "ConnectTimeout=10"]
    for path in sockets:
        ssh.extend(("-L", f"{path}:{remote}/{path.name.split('-', 1)[1]}"))
    command = [
        *shlex.split(args.member_prefix), "python3", str(work / "member.py"), remote,
        str(work / "fabric-coherent-worker"), role, args.image, args.initrd,
        str(args.primary_mib), str(args.peer_mib), str(args.primary_cpus), str(args.peer_cpus),
        "console=ttyAMA0 rdinit=/init panic=-1",
    ]
    proc = await asyncio.create_subprocess_exec(
        *ssh, getattr(args, role), shlex.join(command),
        stdin=asyncio.subprocess.PIPE if role == "primary" else asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
    )
    cleanup.push_async_callback(stop, proc)
    ready = re.fullmatch(rb"FABRIC_COHERENT_LISTENING ([a-f0-9-]{36})\n", await proc.stdout.readline())
    if not ready:
        raise RuntimeError(f"{role} did not open coherent streams")
    streams = []
    for path in sockets:
        reader, writer = await asyncio.open_unix_connection(str(path))
        cleanup.callback(writer.close)
        streams.append((reader, writer))
    return proc, streams, ready[1]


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


async def check_worker(proc, role):
    status = await proc.wait()
    if status:
        raise RuntimeError(f"{role} coherent worker exited with status {status}")


async def run(args):
    async with AsyncExitStack() as cleanup:
        directory = Path(cleanup.enter_context(tempfile.TemporaryDirectory(prefix="fc-", dir="/tmp")))
        nonce = secrets.token_hex(12)
        async with asyncio.timeout(args.timeout):
            async with asyncio.TaskGroup() as starts:
                primary = starts.create_task(member(args, "primary", "a", directory, nonce, cleanup))
                peer = starts.create_task(member(args, "peer", "b", directory, nonce, cleanup))
            primary, first, first_boot = primary.result()
            peer, second, second_boot = peer.result()
            if first_boot == second_boot:
                raise RuntimeError("both coherent workers resolved to the same host boot")
            async with asyncio.TaskGroup() as workers:
                for (r1, w1), (r2, w2) in zip(first, second):
                    workers.create_task(relay(r1, w2))
                    workers.create_task(relay(r2, w1))
                result = workers.create_task(console(primary, args.command))
                workers.create_task(check_worker(primary, "primary"))
                workers.create_task(check_worker(peer, "peer"))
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
