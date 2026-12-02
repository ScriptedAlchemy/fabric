import mmap
import struct
import sys

layout = struct.Struct("<4I")
with open("/dev/shm/" + sys.argv[1], "r+b") as region:
    with mmap.mmap(region.fileno(), 0, flags=mmap.MAP_SHARED) as page:
        layout.pack_into(page, 0, 10, 20, 30, 40)
        sys.stdout.buffer.write(b"R")
        sys.stdout.buffer.flush()
        if sys.stdin.buffer.read(1) != b"G":
            raise RuntimeError("Missing peer completion signal")
        print(*layout.unpack_from(page))
