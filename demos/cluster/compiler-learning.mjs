import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

export async function measureCompiler(vm, directory, checkpoint) {
  const names = ["tcc", "ld-linux-aarch64.so.1", "libm.so.6", "libpthread.so.0", "libdl.so.2", "libc.so.6"];
  const files = Object.fromEntries(await Promise.all(names.map(async name => [name, new Uint8Array(await readFile(join(directory, name)))])));
  const expected = [];
  const scratch = await mkdtemp(join(tmpdir(), "fabric-compiler-"));
  try {
    for (let unit = 0; unit < 4; ++unit) {
      const source = Array.from({ length: 256 }, (_, i) =>
        `unsigned f${unit}_${i}(unsigned x) { for(unsigned k=0;k<8;k++) x=(x^(x>>13))*${(2*i+3) * (2*unit+1)}u+k; return x; }\n`).join("");
      files[`u${unit}.c`] = new TextEncoder().encode(source);
      const path = join(scratch, "reference.o");
      execFileSync(join(directory, "tcc"), ["-c", "-x", "c", "-", "-o", path], { input: source });
      const object = await readFile(path);
      expected.push(createHash("sha256").update(object).digest("hex"));
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  await vm.mount("/inputs", files, { readOnly: true });
  async function run(command) {
    const result = await vm.exec("sh", ["-ec", command], { timeout: 240_000 });
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    return result.stdout.trim();
  }
  await run("mkdir /tmp/build; cp /inputs/* /tmp/build/; chmod 700 /tmp/build/ld-linux-aarch64.so.1 /tmp/build/tcc");
  checkpoint("setup");
  for (let epoch = 1; epoch <= 6; ++epoch) {
    const output = await run(`cd /tmp/build
pids=''
for i in 0 1 2 3; do
  ./ld-linux-aarch64.so.1 --library-path . ./tcc -c -x c - -o u$i.o < u$i.c &
  pids="$pids $!"
done
for pid in $pids; do wait $pid || exit 1; done
sha256sum u?.o`);
    assert.deepEqual(output.split("\n").map(line => line.split(/\s+/)[0]), expected);
    checkpoint(`build-${epoch}`, { objects: expected });
  }
}
