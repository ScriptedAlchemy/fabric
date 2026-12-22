import argparse
import fcntl
import json
import os
import resource
import select
import signal
import socket
import struct
import subprocess
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("stub", type=Path)
parser.add_argument("start", type=Path)
parser.add_argument("wrapped_stub", type=Path)
parser.add_argument("wrapped_start", type=Path)
parser.add_argument("--case")
args = parser.parse_args()

PROCESS = "00112233-4455-6677-8899-aabbccddeeff"
ROOT = "ffeeddcc-bbaa-9988-7766-554433221100"
MAX_FRAME = 4 * 1024 * 1024
MAX_DATA = 64 * 1024
MIB = 1024 * 1024


def line(frame):
    return (json.dumps(frame, ensure_ascii=True, separators=(",", ":")) + "\n").encode()


def spawn(**fields):
    return dict(t="spawn", id=PROCESS, root=ROOT, path="/bin/true", cwd="/",
                argv=["true"], env=["PATH=/bin"], stdin="null-device") | fields


def ended(**fields):
    return line(dict(t="exit", id=PROCESS) | fields)


def output(fd, data, process=PROCESS):
    return b"\x00" + bytes([fd]) + struct.pack("<I", len(data)) + bytes.fromhex(process.replace("-", "")) + data


def await_reply(reader, kind, fd=None, value=None):
    raw = reader.readline()
    assert raw, f"stub closed before {kind}"
    actual = json.loads(raw)
    expected = dict(t=kind, id=PROCESS)
    if fd is not None:
        expected["fd"] = fd
    if kind == "credit":
        expected["bytes"] = value
    if kind == "signal":
        expected["signal"] = value
    assert actual == expected, (actual, expected)


@contextmanager
def running_stub(*, wrapped=False, stdin=None, stdout=None, stderr=None, stack=None, preexec=None, env=None, pass_fds=()):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind("\0fabric-span.stub")
        server.listen()

        def child_options():
            if stack:
                resource.setrlimit(resource.RLIMIT_STACK, (stack, stack))
            if preexec:
                preexec()

        stub = args.wrapped_stub if wrapped else args.stub
        with subprocess.Popen([stub], stdin=stdin, stdout=stdout, stderr=stderr, pass_fds=pass_fds,
                              preexec_fn=child_options, env=os.environ | (env or {})) as child:
            try:
                pidfd = os.pidfd_open(child.pid)
                try:
                    ready, _, _ = select.select([server, pidfd], [], [])
                    assert server in ready, f"stub exited before connecting: {child.wait()}"
                finally:
                    os.close(pidfd)
                conn, _ = server.accept()
                with conn, conn.makefile("rb") as reader:
                    yield child, conn, reader
            finally:
                if child.poll() is None:
                    child.kill()


def finish(child, conn, status=7):
    conn.sendall(ended(status=status))
    conn.shutdown(socket.SHUT_WR)
    assert child.wait() == status, child.returncode


def test_drain_queue():
    payload = bytes(range(256)) * (MAX_DATA // 256)
    with tempfile.TemporaryFile() as stdout, running_stub(stdout=stdout) as (child, conn, reader):
        conn.sendall(line(spawn()) + b"".join(output(1, payload) for _ in range(8)))
        conn.sendall(line(dict(t="stats", id=PROCESS, elapsedMs=1.2, userMs=0, systemMs=0, maxRssKiB=1)))
        finish(child, conn)
        for _ in range(8):
            await_reply(reader, "credit", 1, len(payload))
        stdout.seek(0)
        assert stdout.read() == payload * 8


def test_socket_stdio_credit_and_eof():
    caller_in, stub_in = socket.socketpair()
    caller_out, stub_out = socket.socketpair()
    with caller_in, stub_in, caller_out, stub_out:
        caller_out.settimeout(5)
        with running_stub(stdin=stub_in, stdout=stub_out) as (child, conn, reader):
            conn.settimeout(5)
            conn.sendall(line(spawn(stdin="stream", sockets=3)))
            caller_in.sendall(b"abc")
            caller_in.shutdown(socket.SHUT_WR)
            assert not select.select([conn], [], [], 0.05)[0], "sent input without credit"
            conn.sendall(line(dict(t="credit", id=PROCESS, fd=0, bytes=2)))
            first = output(0, b"ab")
            assert reader.read(len(first)) == first
            conn.sendall(line(dict(t="credit", id=PROCESS, fd=0, bytes=2)))
            last = output(0, b"c")
            assert reader.read(len(last)) == last
            await_reply(reader, "in-end")
            conn.sendall(output(1, b"hello") + line(dict(t="out-end", id=PROCESS, fd=1)))
            await_reply(reader, "credit", 1, 5)
            assert caller_out.recv(5, socket.MSG_WAITALL) == b"hello"
            assert not select.select([caller_out], [], [], 0.05)[0], "another holder keeps stdout open"
            stub_out.close()
            assert caller_out.recv(1) == b""
            assert child.poll() is None, "descriptor EOF waited for process exit"
            finish(child, conn)


def fill_pipe():
    read, write = os.pipe()
    size = fcntl.fcntl(write, fcntl.F_GETPIPE_SZ)
    assert os.write(write, b"X" * size) == size
    return read, write, size


def test_blocked_descriptor():
    read, write, size = fill_pipe()
    try:
        with running_stub(stdout=write, stderr=subprocess.PIPE) as (child, conn, reader):
            conn.sendall(line(spawn()) + output(1, b"queued") + output(2, b"other"))
            await_reply(reader, "credit", 2, 5)
            assert child.stderr.read(5) == b"other"
            conn.sendall(ended(status=7))
            conn.shutdown(socket.SHUT_WR)
            assert os.read(read, size) == b"X" * size
            assert os.read(read, 6) == b"queued"
            await_reply(reader, "credit", 1, 6)
            assert child.wait() == 7
    finally:
        os.close(read)
        os.close(write)


def test_failed_transport():
    read, write, _ = fill_pipe()
    try:
        with running_stub(stdout=write, stderr=subprocess.PIPE) as (child, conn, reader):
            conn.sendall(line(spawn()) + output(1, b"queued") + output(2, b"other"))
            await_reply(reader, "credit", 2, 5)
            conn.shutdown(socket.SHUT_RDWR)
            assert child.wait() == 255
    finally:
        os.close(read)
        os.close(write)


def test_partial_error():
    with running_stub(wrapped=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                      env={"SPAN_SHIM_PARTIAL_WRITE": "1"}) as (child, conn, reader):
        conn.sendall(line(spawn()) + output(1, b"partial and failed"))
        await_reply(reader, "credit", 1, 7)
        await_reply(reader, "closed", 1)
        conn.sendall(output(1, b"discarded") + output(2, b"other"))
        await_reply(reader, "credit", 2, 5)
        finish(child, conn)
        assert reader.read() == b""
        assert child.stdout.read() == b"partial"
        assert child.stderr.read() == b"other"


def test_credit_refill():
    gate, release = os.pipe()
    try:
        with running_stub(wrapped=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                          pass_fds=(gate,), env={"SPAN_SHIM_WRITE_GATE": str(gate)}) as (child, conn, reader):
            frame = output(1, b"x" * MAX_DATA)
            conn.sendall(line(spawn()) + frame * (MIB // MAX_DATA) + output(2, b"full"))
            await_reply(reader, "credit", 2, 4)
            os.write(release, b"x")
            await_reply(reader, "credit", 1, 7)
            conn.sendall(output(1, b"refill!") + output(2, b"other"))
            await_reply(reader, "credit", 2, 5)
            conn.shutdown(socket.SHUT_RDWR)
            assert child.wait() == 255
    finally:
        os.close(gate)
        os.close(release)


def test_closed_descriptor():
    def close_outputs():
        os.close(1)
        os.close(2)

    with running_stub(preexec=close_outputs) as (child, conn, reader):
        conn.sendall(line(spawn()) + output(2, b"closed"))
        await_reply(reader, "closed", 2)
        conn.sendall(output(1, b"closed"))
        await_reply(reader, "closed", 1)
        finish(child, conn)


def test_small_stack():
    with running_stub(stdout=subprocess.PIPE, stack=256 * 1024) as (child, conn, reader):
        conn.sendall(line(spawn()) + output(1, b"small stack"))
        await_reply(reader, "credit", 1, 11)
        child.send_signal(signal.SIGUSR1)
        await_reply(reader, "signal", value=signal.SIGUSR1)
        conn.sendall(ended(signal=signal.SIGPIPE))
        conn.shutdown(socket.SHUT_WR)
        assert child.wait() == -signal.SIGPIPE


def test_inherited_signal():
    def dispositions():
        signal.signal(signal.SIGUSR1, signal.SIG_IGN)
        signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM})

    with running_stub(preexec=dispositions) as (child, conn, _):
        conn.sendall(line(spawn()) + ended(signal=signal.SIGTERM))
        conn.shutdown(socket.SHUT_WR)
        assert child.wait() == -signal.SIGTERM
    with running_stub(preexec=dispositions, stderr=subprocess.PIPE, stdout=subprocess.PIPE) as (child, conn, _):
        command = "import signal; print(signal.getsignal(signal.SIGUSR1) == signal.SIG_IGN)"
        conn.sendall(line(spawn(path=sys.executable, argv=[sys.executable, "-c", command])) + ended(error="retry", neverStarted=True))
        conn.shutdown(socket.SHUT_WR)
        assert child.wait() == 0
        assert child.stdout.read() == b"True\n"


def test_lost_process():
    command = [sys.executable, "-c", "raise SystemExit(17)"]
    with running_stub(stdout=subprocess.PIPE) as (child, conn, _):
        conn.sendall(line(spawn(path=command[0], argv=command)) + output(1, b"x" * 65536)
                     + ended(signal=signal.SIGKILL, lost=True))
        conn.shutdown(socket.SHUT_WR)
        assert child.wait() == -signal.SIGKILL
    with running_stub() as (child, conn, _):
        conn.sendall(line(spawn(path=command[0], argv=command)) + ended(error="execution status unavailable"))
        conn.shutdown(socket.SHUT_WR)
        assert child.wait() == 255


def test_buffered_reader():
    with running_stub(wrapped=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                      env={"SPAN_SHIM_COUNT_READS": "1"}) as (child, conn, reader):
        frame = line(spawn(env=["LONG=" + "x" * 100_000]))
        conn.sendall(frame[:3])
        conn.sendall(frame[3:] + output(2, b"buffered") + output(1, b"\0\n{"))
        replies = [json.loads(reader.readline()), json.loads(reader.readline())]
        assert sorted((r["fd"], r["bytes"]) for r in replies) == [(1, 3), (2, 8)], replies
        finish(child, conn)
        assert child.stdout.read() == b"\0\n{"
        assert child.stderr.read() == b"buffered"


def test_frame_limits():
    frame = line(spawn(env=["X="]))
    env = ["X=" + "x" * (MAX_FRAME - len(frame))]
    frame = line(spawn(env=env))
    assert len(frame) == MAX_FRAME
    with running_stub() as (child, conn, _):
        conn.sendall(frame)
        finish(child, conn)
    with running_stub() as (child, conn, _):
        conn.sendall(frame[:-2] + b" \x7d\n")
        assert child.wait() == 255
    expect_vectors(["true"], env, raw=frame)


def test_short_stub_frames():
    data = output(1, b"abcdef")
    cuts = [bytes([0]), data[:2], data[:6], data[:22], data[:-1],
            output(1, b"wrong process", ROOT), ended(id=ROOT, status=7),
            ended(status=4294967296), ended(status=18446744073709551616)]
    for tail in cuts:
        with running_stub(stdout=subprocess.DEVNULL) as (child, conn, _):
            conn.sendall(line(spawn()) + tail)
            conn.shutdown(socket.SHUT_WR)
            assert child.wait() == 255, (tail, child.returncode)
    frame = ended(status=7)
    for end in [1, frame.index(b","), frame.index(b'"status"') + 9, len(frame) - 1]:
        with running_stub() as (child, conn, _):
            conn.sendall(line(spawn()) + frame[:end])
            conn.shutdown(socket.SHUT_WR)
            assert child.wait() == 255
    with running_stub() as (child, conn, _):
        conn.sendall(line(spawn()) + b'{"t":"exit","id":"' + PROCESS.encode() + b'","status":7\n')
        conn.shutdown(socket.SHUT_WR)
        assert child.wait() == 255


def run_start(wire, *, wrapped=True):
    binary = args.wrapped_start if wrapped else args.start
    parent, child = socket.socketpair()
    with parent, child:
        # Keep both original descriptors away from 3 and 4 before mapping them in the child.
        inherited = fcntl.fcntl(child, fcntl.F_DUPFD_CLOEXEC, 5)
        try:
            launcher = "import os,sys; fd=int(sys.argv[1]); os.dup2(fd,3); os.dup2(fd,4); os.close(fd); os.execv(sys.argv[2],sys.argv[2:])"
            with subprocess.Popen([sys.executable, "-c", launcher, str(inherited), binary], pass_fds=(inherited,),
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
                parent.sendall(wire)
                parent.shutdown(socket.SHUT_WR)
                # Read stdout first as the fixture can write more than a pipe's capacity.
                out, err = p.communicate()
                assert not err, err
                # The parent kept a second descriptor on this endpoint while the child ran.
                child.close()
                os.close(inherited)
                inherited = None
                with parent.makefile("rb") as reader:
                    reply = reader.read()
                return p.returncode, reply, out
        finally:
            if inherited is not None:
                os.close(inherited)


def expect_vectors(argv, env, *, raw=None, prefix=b""):
    wire = raw if raw is not None else line(spawn(argv=argv, env=env))
    code, reply, out = run_start(wire)
    assert (code, reply) == (126, b"2\n"), (code, reply, out[:100])
    encode = lambda vectors: b"".join(v.encode() + b"\0" for v in vectors)
    expected = prefix + b"exec /bin/true 1 1\n" + encode(argv) + b"\0" + encode(env)
    assert out == expected, (out[:150], expected[:150])


def test_vectors():
    for n in (0, 1, 7, 8, 9, 16, 64):
        expect_vectors([""] + [str(i) for i in range(1, n)] if n else [], [f"N{i}=x" for i in range(n)])
    expect_vectors(["x" * 100_000], ["X=" + "y" * 100_000])


def test_escapes():
    escaped = b'"\\\"\\\\\\/\\b\\f\\n\\r\\t\\u0001\\u00B5\\u2028\\u2029\\ud83d\\ude00\\ud800x\\udc00\\ud800\\u2029"'
    decoded = '"\\/\b\f\n\r\t\x01µ\u2028\u2029😀�x��\u2029'
    wire = line(spawn(argv=["ARGUMENT"], env=["ENVIRONMENT"]))
    wire = wire.replace(b'"ARGUMENT"', escaped).replace(b'"ENVIRONMENT"', escaped)
    expect_vectors([decoded], [decoded], raw=wire)
    for bad in (b'"\\u0000"', b'"\\q"', b'"\\u001"', b'"\\ud800\\u00"'):
        code, reply, out = run_start(wire.replace(escaped, bad))
        assert (code, reply, out) == (126, b"22\n", b""), (bad, code, reply, out)


def test_credentials():
    # These match the shim's current IDs. No redundant setter should run.
    expect_vectors(["true"], ["PATH=/bin"], raw=line(spawn(uid=4294967294, gid=2147483648)))
    expect_vectors(["true"], ["PATH=/bin"], raw=line(spawn(uid=2147483648, gid=4294967294)),
                   prefix=b"gid 4294967294\nuid 2147483648\n")
    limits = [dict(resource=7, soft=4294967298, hard=9007199254740991),
              dict(resource=8, soft=None, hard=None)]
    for n in (0, 7, 63, 64):
        groups = [2147483648 + i for i in range(n)]
        kwargs = dict(uid=4294967294, gid=2147483648, umask=0o027, groups=groups, rlimits=limits)
        wire = (json.dumps(spawn(**kwargs)) + "\n").encode()
        prefix = b"limit 7 4294967298 9007199254740991\nlimit 8 18446744073709551615 18446744073709551615\numask 23\n"
        group_line = " ".join(map(str, ["groups", n, *groups])) + "\n"
        if n or os.getgroups():
            prefix += group_line.encode()
        expect_vectors(["true"], ["PATH=/bin"], raw=wire, prefix=prefix)


def test_invalid_start():
    limits = [dict(resource=7, soft=None, hard=9007199254740991)]
    wire = line(spawn(uid=4294967294, gid=2147483648, groups=[1], umask=23, rlimits=limits))
    # A cut in each field must fail even when followed by LF.
    cuts = [i + len(k) for k in [b'"t":"sp', b'"id":"00', b'"root":"ff', b'"path":"/bi', b'"cwd":"',
            b'"argv":["tr', b'"env":["PA', b'"stdin":"null', b'"uid":42', b'"gid":21', b'"groups":[1',
            b'"umask":2', b'"resource":7', b'"soft":nu', b'"hard":90'] for i in [wire.index(k)]]
    cases = [wire[:i] + b"\n" for i in cuts] + [wire[:-1]]
    cases += [line(spawn(**kw)) for kw in [
        dict(uid=2**32), dict(gid=2**32), dict(umask=512), dict(groups=[-1]), dict(groups=[2**32]),
        dict(groups=list(range(65))), dict(rlimits=limits * 2),
        dict(rlimits=[dict(resource=2**32, soft=None, hard=None)]),
        dict(rlimits=[dict(resource=7, soft=2**53, hard=None)]),
        dict(rlimits=[dict(resource=7, soft=-1, hard=None)]),
        dict(rlimits=[dict(resource=7, soft=None)]),
    ]]
    for bad in cases:
        assert run_start(bad) == (126, b"22\n", b""), bad


def test_real_start():
    code = ("import os; print(os.environ['TEST'], os.umask(0)); "
            "assert all(not os.path.exists('/proc/self/fd/' + fd) for fd in ['3', '4'])")
    wire = line(spawn(path=sys.executable, argv=[sys.executable, "-c", code],
                      env=["TEST=real"], groups=os.getgroups(), umask=0o027))
    assert run_start(wire, wrapped=False) == (0, b"", b"real 23\n")
    assert run_start(line(spawn(path="/no-such-span-program")), wrapped=False) == (126, b"2\n", b"")


# The actual stub uses one fixed Linux abstract socket in its network namespace.
with open(Path(tempfile.gettempdir()) / f"fabric-span-shim-{os.getuid()}.lock", "w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX)
    for name, case in list(globals().items()):
        if name.startswith("test_") and (args.case is None or name == args.case):
            print(name, flush=True)
            case()
