import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import test from "node:test";

const execute = promisify(execFile);

test("the native image recipe rejects an unknown architecture before starting Docker", async () => {
  // Catches a recipe that silently builds arm64 while labelling the output as another architecture.
  await assert.rejects(execute("scripts/build-native-vm-image.sh", ["mips64"]), error => {
    assert.equal(error.code, 2);
    assert.match(error.stderr, /arm64 and x86_64/);
    assert.doesNotMatch(error.stderr, /docker/i);
    return true;
  });
});
