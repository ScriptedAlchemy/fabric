import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const root = join(import.meta.dirname, "..");
const kernels = ["build/unkernel.wasm", "build/unkernel-memory64.wasm"].every(path => existsSync(join(root, path)));

test("a built consumer adopts a second sealed release and refuses untrusted bytes", {
  skip: !kernels && "needs the subtree kernels: run scripts/build-kernel.sh",
}, async () => {
  await promisify(execFile)(process.execPath, [join(import.meta.dirname, "../scripts/release-smoke.mjs")], {
    timeout: 120_000,
  });
});
