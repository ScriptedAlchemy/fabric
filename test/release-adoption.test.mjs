import { execFile } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

test("a built consumer adopts a second sealed release and refuses untrusted bytes", async () => {
  await promisify(execFile)(process.execPath, [join(import.meta.dirname, "../scripts/release-smoke.mjs")], {
    timeout: 120_000,
  });
});
