#!/usr/bin/env python3
"""Boot one 40-vCPU ARM64 Linux guest on two 20-core KVM members over RDMA."""
import argparse
import asyncio
from contextlib import contextmanager
import ipaddress
import os
import re
import secrets
import shlex
import signal
import sys
import termios
import tty

# A controller may detach its SSH child. Record the identity before exec so a
# fresh management session can fence only processes started for this guest.
RECORD = """
import fcntl,os,sys
from pathlib import Path
record=Path(sys.argv.pop(1))
directory=os.open(record.parent, os.O_RDONLY|os.O_DIRECTORY)
fcntl.flock(directory,fcntl.LOCK_EX)
if (record.parent/'.fenced').exists():
    raise SystemExit('session is closing')
pid=os.getpid()
birth=Path('/proc/self/stat').read_text().rsplit(')',1)[1].split()[19]
boot=Path('/proc/sys/kernel/random/boot_id').read_text().strip()
with record.open('x') as f: f.write(f'{pid} {birth} {boot}')
os.close(directory)
"""

FENCE = """
import fcntl,os,select,signal,sys
from pathlib import Path
path=Path(sys.argv[1])
if not path.exists(): sys.exit(0)
directory=os.open(path, os.O_RDONLY|os.O_DIRECTORY)
fcntl.flock(directory,fcntl.LOCK_EX)
(path/'.fenced').touch(exist_ok=True)
boot=Path('/proc/sys/kernel/random/boot_id').read_text().strip()
for name in sys.argv[2:]:
    entry=path/(name+'.pid')
    if not entry.exists(): continue
    pid,birth,saved_boot=entry.read_text().split()
    if saved_boot!=boot: continue
    try:
        fd=os.pidfd_open(int(pid))
    except ProcessLookupError:
        continue
    try:
        current=Path('/proc',pid,'stat').read_text().rsplit(')',1)[1].split()[19]
        if current!=birth: continue
        poll=select.poll()
        poll.register(fd,select.POLLIN)
        for sig in [signal.SIGTERM,signal.SIGKILL]:
            signal.pidfd_send_signal(fd,sig)
            if poll.poll(1500): break
        else: raise RuntimeError(f'{name} did not exit')
    except (FileNotFoundError,ProcessLookupError):
        pass
    finally:
        os.close(fd)
os.close(directory)
"""

# The remote controller provides the console on stdin/stdout. Move the connected
# memory and control sockets onto the worker ABI, including across exec.
CONNECT = """
import os,socket,sys,time
links=[]
for path in sys.argv[1:3]:
    s=socket.socket(socket.AF_UNIX)
    deadline=time.monotonic()+15
    while True:
        try:
            s.connect(path)
            break
        except (FileNotFoundError,ConnectionRefusedError):
            if time.monotonic()>=deadline: raise
            time.sleep(.02)
    links.append(s)
# Duplicate both socket FDs above 4 before replacing either target FD.
import fcntl
fds=[fcntl.fcntl(s,fcntl.F_DUPFD_CLOEXEC,5) for s in links]
for i,fd in enumerate(fds,3): os.dup2(fd,i,inheritable=True)
os.execvp(sys.argv[3],sys.argv[3:])
"""


def options():
    p = argparse.ArgumentParser(description=__doc__)
    for role in ("primary", "peer"):
        p.add_argument(f"--{role}-controller", required=True,
                       help="management command accepting one remote shell command, e.g. 'ssh -T spark-a'")
        p.add_argument(f"--{role}-dir", required=True, help="working directory on this member")
        p.add_argument(f"--{role}-device", help="override the common verbs device on this member")
        p.add_argument(f"--{role}-gid-index", type=int, help="override the common GID index on this member")
        p.add_argument(f"--{role}-port", type=int, help="override the common verbs port on this member")
    p.add_argument("--device", help="verbs device on both members, e.g. rocep1s0f1")
    p.add_argument("--gid-index", type=int, default=0)
    p.add_argument("--port", type=int, default=1)
    p.add_argument("--numa", action=argparse.BooleanOptionalAction, default=None,
                   help="split guest NUMA memory and initial ownership by provider (auto at 256 MiB or more)")
    p.add_argument("--rdma-poll-us", type=int, choices=range(101), default=0, metavar="0..100",
                   help="poll the RAM bridge briefly after work, in microseconds")
    p.add_argument("--compression", choices=("none", "lz4"), default="none",
                   help="page payload compression, negotiated by both workers (default: none)")
    p.add_argument("--rdma-link", default="./rdma-link")
    p.add_argument("--worker", default="./cluster-run")
    p.add_argument("--worker-prefix", default="", help="optional command before worker bootstrap, e.g. 'sudo -n --'")
    p.add_argument("--image", required=True, help="patched ARM64 Linux Image on the primary")
    p.add_argument("--initrd", default="-", help="initramfs path on the primary")
    p.add_argument("--bootargs", default="console=ttyAMA0 rdinit=/init")
    p.add_argument("--ram-mib", type=int, default=1024)
    p.add_argument("--command", help="run a shell command after the serial prompt, report its status, and power off")
    p.add_argument("--ready-text", default="# ", help="literal serial shell prompt used with --command")
    p.add_argument("--timeout", type=float, default=None, help="overall guest timeout in seconds")
    args = p.parse_args()
    if args.numa and args.ram_mib < 256:
        p.error("NUMA requires at least 256 MiB of guest RAM")
    if not 128 <= args.ram_mib <= 1048576 or not args.ready_text or (args.timeout is not None and args.timeout <= 0):
        p.error("invalid RAM, prompt or timeout")
    if args.numa is None:
        args.numa = args.ram_mib >= 256
    return args


def coordinates(line):
    fields = line.split()
    if len(fields) != 4 or len(line) >= 128:
        raise ValueError(f"invalid RDMA coordinates: {line[:128]!r}")
    qp, seq, mtu = map(int, fields[:3])
    ipaddress.IPv6Address(fields[3].decode("ascii"))
    if not (0 < qp <= 0xffffff and 0 <= seq <= 0xffffff and 1 <= mtu <= 5):
        raise ValueError("invalid RDMA queue pair, sequence, or MTU")
    return line


async def run(args):
    roles = ("primary", "peer")
    procs, dirs = [], {}

    async def launch(role, command, **streams):
        ctl = shlex.split(getattr(args, role + "_controller"))
        if not ctl:
            raise ValueError("empty controller")
        proc = await asyncio.create_subprocess_exec(*ctl, command, start_new_session=True, **streams)
        procs.append(proc)
        return proc

    async def bridges(channel):
        pair = []
        for role in roles:
            device = getattr(args, role + "_device") or args.device
            port = getattr(args, role + "_port")
            gid = getattr(args, role + "_gid_index")
            if not device:
                raise ValueError(f"missing RDMA device for {role}")
            argv = ["python3", "-c", RECORD + "\nos.execvp(sys.argv[1],sys.argv[1:])",
                    dirs[role] + "/" + channel + ".pid", args.rdma_link, "listen", dirs[role] + "/" + channel, device,
                    str(args.port if port is None else port), str(args.gid_index if gid is None else gid)]
            if channel == "ram" and args.rdma_poll_us:
                argv.append(str(args.rdma_poll_us))
            cmd = "cd " + shlex.quote(getattr(args, role + "_dir")) + " && exec " + shlex.join(argv)
            pair.append(await launch(role, cmd, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE))
        lines = await asyncio.wait_for(asyncio.gather(*(p.stdout.readline() for p in pair)), 25)
        for proc, line in zip(pair, reversed(lines)):
            proc.stdin.write(coordinates(line))
            await proc.stdin.drain()
        return pair

    try:
        for role in roles:
            proc = await launch(role, "mktemp -d /tmp/unkernel-kvm.XXXXXXXX",
                                stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE)
            data, _ = await asyncio.wait_for(proc.communicate(), 20)
            path = data.decode().strip()
            if proc.returncode or not re.fullmatch(r"/tmp/unkernel-kvm\.[A-Za-z0-9]{8}", path):
                raise RuntimeError(f"{role}: failed to make private socket directory")
            dirs[role] = path
        links = [*await bridges("ram"), *await bridges("control")]
        guests = {}
        interactive = args.command is None and sys.stdin.isatty()
        for role in roles:
            codec = "FABRIC_KVM_LZ4=" + ("1" if args.compression == "lz4" else "0")
            topology = "FABRIC_KVM_NUMA=" + ("1" if args.numa else "0")
            argv = [*shlex.split(args.worker_prefix), "env", codec, topology, "python3", "-c", RECORD + CONNECT, dirs[role] + "/worker.pid",
                    dirs[role] + "/ram", dirs[role] + "/control", args.worker, role,
                    args.image, args.initrd, str(args.ram_mib), args.bootargs]
            cmd = "cd " + shlex.quote(getattr(args, role + "_dir")) + " && exec " + shlex.join(argv)
            stdin = asyncio.subprocess.DEVNULL if role == "peer" else (
                asyncio.subprocess.PIPE if args.command is not None or interactive else None)
            guests[role] = await launch(role, cmd, stdin=stdin, stdout=asyncio.subprocess.PIPE if role == "primary" else sys.stderr)
        primary = guests["primary"]
        async def check(proc, description):
            if await proc.wait():
                raise RuntimeError(f"{description} exited with {proc.returncode}")

        with console_input(primary, interactive):
            result, *_ = await asyncio.wait_for(asyncio.gather(
                console_output(primary, args), *(check(p, r + " worker") for r, p in guests.items()),
                *(check(p, "RDMA bridge") for p in links)), args.timeout)
        return result
    finally:
        # The bridge treats management EOF as an immediate request to stop.
        for proc in procs:
            if proc.stdin:
                proc.stdin.close()
        async def fence(role, path):
            bridge = ["python3", "-c", FENCE, path, "ram", "control"]
            worker = [*shlex.split(args.worker_prefix), "python3", "-c", FENCE, path, "worker"]
            files = ("ram", "control", "ram.pid", "control.pid", "worker.pid", ".fenced")
            remove = ["rm", "-f", "--", *(path + "/" + name for name in files)]
            # A reboot may already have removed the private session directory.
            cmd = ("if [ -d " + shlex.quote(path) + " ]; then " +
                   " && ".join(shlex.join(x) for x in (bridge, worker, remove, ["rmdir", "--", path])) +
                   "; fi")
            proc = await launch(role, cmd, stdin=asyncio.subprocess.DEVNULL)
            try:
                status = await asyncio.wait_for(proc.wait(), 15)
            except TimeoutError:
                proc.kill()
                await proc.wait()
                status = -1
            if status:
                print(f"{role}: could not fence workers for {path}", file=sys.stderr)
                return False
            return True
        results = await asyncio.gather(*(fence(role, path) for role, path in dirs.items()))
        live = [p for p in procs if p.returncode is None]
        if live:
            waiting = {asyncio.create_task(p.wait()): p for p in live}
            _, pending = await asyncio.wait(waiting, timeout=2)
            for task in pending:
                try:
                    waiting[task].terminate()
                except ProcessLookupError:
                    pass
            if pending:
                _, pending = await asyncio.wait(pending, timeout=2)
                for task in pending:
                    try:
                        waiting[task].kill()
                    except ProcessLookupError:
                        pass
                if pending:
                    _, pending = await asyncio.wait(pending, timeout=2)
                    for task in pending:
                        task.cancel()
        if not all(results) and sys.exc_info()[0] is None:
            raise RuntimeError("remote worker cleanup incomplete")


@contextmanager
def console_input(primary, enabled):
    if not enabled:
        yield
        return
    fd = sys.stdin.fileno()
    loop = asyncio.get_running_loop()
    previous = termios.tcgetattr(fd)
    def forward():
        chunk = os.read(fd, 4096)
        if b"\x1d" in chunk:
            loop.remove_reader(fd)
            os.kill(os.getpid(), signal.SIGINT)
        elif chunk:
            primary.stdin.write(chunk)
        else:
            loop.remove_reader(fd)
            primary.stdin.close()
    print("Console connected. Press Ctrl+] to disconnect.", file=sys.stderr)
    try:
        tty.setraw(fd)
        loop.add_reader(fd, forward)
        yield
    finally:
        loop.remove_reader(fd)
        termios.tcsetattr(fd, termios.TCSADRAIN, previous)


def command_lines(command, token, prompt):
    # BusyBox ash's interactive line buffer is 1024 bytes. Acknowledge each
    # bounded line before feeding more bytes into the serial receive queue.
    data = command.encode()
    if len(data) <= 512 and all(32 <= byte < 127 for byte in data):
        invoke = "sh -c " + shlex.quote(command)
    else:
        var = "__" + token.lower()
        for i in range(0, len(data), 144):
            chunk = "".join(f"\\0{byte:03o}" for byte in data[i:i+144])
            ack = f"{token}_{i}"
            previous = '"$' + var + '"' if i else ""
            line = f"{var}={previous}'{chunk}'; printf '\\n%s\\n' {ack}\n"
            yield prompt, line.encode()
            prompt = ("\n" + ack + "\r\n").encode()
        # The final dot protects trailing newlines from shell substitution.
        invoke = f'{var}=$(printf "%b." "${var}"); sh -c "${{{var}%.}}"'
    yield prompt, (invoke + "; rc=$?; printf '\\n%s=%d\\n' " + token + ' "$rc"; poweroff -f\n').encode()


async def console_output(primary, args):
    token = "FABRIC_" + secrets.token_hex(12)
    marker = re.compile(rb"(?:^|\n)" + token.encode() + rb"=(\d{1,3})\r?\n")
    lines = iter(()) if args.command is None else command_lines(args.command, token, args.ready_text.encode())
    pending = next(lines, None)
    status, tail = None, b""
    while block := await primary.stdout.read(65536):
        sys.stdout.buffer.write(block)
        sys.stdout.buffer.flush()
        if args.command is None:
            continue
        window = tail + block
        if pending and (pending[0] in window or pending[0].replace(b"\r\n", b"\n") in window):
            primary.stdin.write(pending[1])
            await primary.stdin.drain()
            pending = next(lines, None)
        match = marker.search(window)
        if match:
            status = int(match[1])
        tail = window[-max(len(pending[0]) if pending else 0, len(token) + 8):]
    if args.command is not None and status is None:
        raise RuntimeError("guest serial console closed before command completion")
    return status or 0


if __name__ == "__main__":
    # Give cancellation and terminal closure the same cleanup as Ctrl+C.
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, lambda *_: os.kill(os.getpid(), signal.SIGINT))
    try:
        sys.exit(asyncio.run(run(options())))
    except (OSError, RuntimeError, ValueError, TimeoutError) as exc:
        print(f"native-kvm-pair: {exc or type(exc).__name__}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)
