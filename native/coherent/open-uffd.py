#!/usr/bin/env python3
"""Open /dev/userfaultfd as root on fd 5, then run a command as the sudo caller."""
import os
import pwd
import sys

caller = pwd.getpwuid(int(os.environ["SUDO_UID"]))
fd = os.open("/dev/userfaultfd", os.O_RDWR | os.O_CLOEXEC)
if fd == 5:
    os.set_inheritable(fd, True)
else:
    os.dup2(fd, 5, inheritable=True)
    os.close(fd)
os.initgroups(caller.pw_name, caller.pw_gid)
os.setgid(caller.pw_gid)
os.setuid(caller.pw_uid)
os.environ["FABRIC_COHERENT_UFFD_DEVICE"] = "5"
os.execvp(sys.argv[1], sys.argv[1:])
