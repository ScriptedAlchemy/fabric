// node lab/demos/workloads/tinycc.mjs KERNEL TINYCC_DIR [MANIFEST] on AArch64 Linux.
// Prints object SHA-256s and six phase receipts after comparing each guest object
// with its native TinyCC build. Each phase returns the digest of the checked hash list.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { withPair } from "../fabric/local-pair.mjs";

const [kernelPath, directory, manifest] = process.argv.slice(2);
await withPair({ self: import.meta.url, kernelPath, manifest }, async ({ vm, sh, measure, report }) => {
  if (!directory) throw new Error("Expected a directory containing AArch64 TinyCC and its libraries");
  const names = ["tcc", "ld-linux-aarch64.so.1", "libm.so.6", "libpthread.so.0", "libdl.so.2", "libc.so.6"];
  const files = Object.fromEntries(await Promise.all(names.map(async name => [name, new Uint8Array(await readFile(join(directory, name)))])));
  const objectSha256 = {};
  const scratch = await mkdtemp(join(tmpdir(), "fabric-compiler-"));
  try {
    for (let unit = 0; unit < 4; ++unit) {
      const source = Array.from({ length: 256 }, (_, i) =>
        `unsigned f${unit}_${i}(unsigned x) { for(unsigned k=0;k<8;k++) x=(x^(x>>13))*${(2*i+3) * (2*unit+1)}u+k; return x; }\n`).join("");
      files[`u${unit}.c`] = new TextEncoder().encode(source);
      const path = join(scratch, "reference.o");
      execFileSync(join(directory, "tcc"), ["-c", "-x", "c", "-", "-o", path], { input: source });
      const object = await readFile(path);
      objectSha256[`u${unit}.o`] = createHash("sha256").update(object).digest("hex");
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  files["objects.sha256"] = new TextEncoder().encode(Object.entries(objectSha256).map(([name, hash]) => `${hash}  ${name}\n`).join(""));
  await vm.mount("/inputs", files, { readOnly: true });
  await sh("mkdir /tmp/build; cp /inputs/* /tmp/build/; chmod 700 /tmp/build/ld-linux-aarch64.so.1 /tmp/build/tcc");
  const phases = [];
  for (let epoch = 1; epoch <= 6; ++epoch) {
    phases.push(await measure(`build-${epoch}`, `cd /tmp/build
rm -f u0.o u1.o u2.o u3.o
pids=''
for i in 0 1 2 3; do
  ./ld-linux-aarch64.so.1 --library-path . ./tcc -c -x c - -o u$i.o < u$i.c &
  pids="$pids $!"
done
for pid in $pids; do wait $pid || exit 1; done
hashes=$(sha256sum u0.o u1.o u2.o u3.o)
expected=$(cat objects.sha256)
if [ "$hashes" != "$expected" ]; then
  printf 'TinyCC object digests differ from the native reference:\n%s\n' "$hashes" >&2
  exit 1
fi
printf '%s\n' "$hashes" | sha256sum | cut -d ' ' -f 1`, { work: "build" }));
  }
  console.log(JSON.stringify({ ...report(), objectSha256, phases }, null, 2));
});
