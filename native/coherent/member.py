#!/usr/bin/env python3
"""Attach one coherent worker to two private OpenSSH forwards."""
import fcntl
import os
import re
import socket
import sys
from contextlib import ExitStack
from pathlib import Path


def main():
    directory = Path(sys.argv[1])
    if not re.fullmatch(r"/tmp/fc-[a-f0-9]{24}-[ab]", str(directory)):
        raise ValueError("invalid coherent session directory")
    with ExitStack() as cleanup:
        directory.mkdir(mode=0o700)
        cleanup.callback(directory.rmdir)
        listeners = []
        for name in ("ram", "control"):
            path = directory / name
            listener = cleanup.enter_context(socket.socket(socket.AF_UNIX))
            listener.settimeout(20)
            listener.bind(str(path))
            cleanup.callback(path.unlink)
            listener.listen(1)
            listeners.append(listener)
        boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        print(f"FABRIC_COHERENT_LISTENING {boot}", flush=True)
        links = [cleanup.enter_context(listener.accept()[0]) for listener in listeners]
        copies = [fcntl.fcntl(link, fcntl.F_DUPFD_CLOEXEC, 6) for link in links]

    # ExitStack must close the original sockets before we reuse fd 3 and 4.
    for fd, copy in enumerate(copies, 3):
        os.dup2(copy, fd, inheritable=True)
        os.close(copy)
    os.execv(sys.argv[2], sys.argv[2:])


if __name__ == "__main__":
    main()
