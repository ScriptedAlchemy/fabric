import struct
import subprocess
from multiprocessing.shared_memory import SharedMemory
from pathlib import Path
from select import select

LAYOUT = struct.Struct("<4I")
INITIAL = (10, 20, 30, 40)
EXPECTED = (20, 40, 30, 40)
NODE_PEER = Path(__file__).with_name("node-peer.mjs")


def main():
    region = SharedMemory(create=True, size=LAYOUT.size)
    try:
        with subprocess.Popen(
            ["node", "--experimental-ffi", str(NODE_PEER), region.name],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
        ) as node:
            try:
                ready, _, _ = select([node.stdout], [], [], 10)
                if not ready or node.stdout.read(1) != b"R":
                    raise RuntimeError("Node did not map the shared memory")

                LAYOUT.pack_into(region.buf, 0, *INITIAL)
                print(f"Python wrote {INITIAL} after Node mapped the region", flush=True)

                node.stdin.write(b"G")
                node.stdin.close()
                if node.wait(timeout=10) != 0:
                    raise RuntimeError("Node failed while updating the shared memory")
            finally:
                if node.poll() is None:
                    node.kill()

        observed = LAYOUT.unpack_from(region.buf)
        if observed != EXPECTED:
            raise RuntimeError(f"Expected {EXPECTED}, got {observed}")
        print(f"Python read {observed} from the same mapping after Node doubled the first two values")
    finally:
        region.close()
        region.unlink()


if __name__ == "__main__":
    main()
