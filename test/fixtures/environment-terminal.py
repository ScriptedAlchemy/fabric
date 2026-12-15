import fcntl
import os
import pty
import select
import signal
import struct
import subprocess
import sys
import termios
import threading

master, slave = pty.openpty()
original = termios.tcgetattr(slave)


def resize(rows, columns):
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))


resize(23, 71)
shell = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave,
                         close_fds=True, start_new_session=True)
received = b""
ended, notify = os.pipe()


def watch():
    shell.wait()
    os.close(notify)


threading.Thread(target=watch, daemon=True).start()


def wait_for(expected):
    global received
    while expected not in received:
        readable, _, _ = select.select([master, ended], [], [])
        if master not in readable:
            raise RuntimeError(f"shell exited {shell.returncode} before {expected!r}: {received!r}")
        part = os.read(master, 8192)
        if not part:
            raise RuntimeError(f"terminal closed before {expected!r}: {received!r}")
        received += part
    preceding, received = received.split(expected, 1)
    return preceding


try:
    wait_for(b"/workspace # ")
    os.write(master, b"test -t 0 && test -t 1 && test -t 2 && stty size\r")
    if b"23 71\r\n" not in wait_for(b"/workspace # "):
        raise RuntimeError("initial guest terminal size or line discipline did not match")
    resize(31, 92)
    os.kill(shell.pid, signal.SIGWINCH)
    for _ in range(16):
        os.write(master, b"stty size\r")
        observed = wait_for(b"/workspace # ")
        if b"31 92\r\n" in observed:
            break
    else:
        raise RuntimeError(f"guest terminal resize did not arrive: {observed!r}")
    os.write(master, b"exit 17\r")
    if shell.wait() != 17:
        raise RuntimeError(f"unexpected guest shell exit {shell.returncode}")
    if termios.tcgetattr(slave) != original:
        raise RuntimeError("shell left its terminal settings changed")
finally:
    if shell.poll() is None:
        shell.terminate()
        shell.wait()
    os.close(master)
    os.close(slave)
    os.close(ended)
