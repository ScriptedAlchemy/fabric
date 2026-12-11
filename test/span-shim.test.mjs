import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const root = new URL("../", import.meta.url).pathname;
const source = join(root, "native/span/shim");

function compiler() {
  if (process.platform === "linux" && process.arch === "arm64") return "cc";
  if (spawnSync("aarch64-linux-gnu-gcc", ["--version"], { encoding: "utf8" }).status === 0) return "aarch64-linux-gnu-gcc";
  return undefined;
}

function pythonHarness(dir, code) {
  const file = join(dir, "harness.py");
  writeFileSync(file, code);
  execFileSync("python3", [file], { stdio: "inherit" });
}

test("the static Span stub preserves queued chunk ownership and reports terminal output", { skip: !compiler() }, t => {
  const cc = compiler();
  const dir = mkdtempSync(join(tmpdir(), "span-shim-"));
  const stub = join(dir, "stub");
  execFileSync(cc, ["-static", "-std=c11", "-O1", "-Wall", "-Wextra", "-Werror", "-pthread",
    join(source, "protocol.c"), join(source, "stub.c"), "-o", stub]);
  pythonHarness(dir, `
import json, os, socket, struct, subprocess
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.bind("\\0fabric-span.stub")
s.listen(1)
out = open(${JSON.stringify(join(dir, "stdout"))}, "wb")
err = open(${JSON.stringify(join(dir, "stderr"))}, "wb")
p = subprocess.Popen(${JSON.stringify(stub)}, stdout=out, stderr=err)
c, _ = s.accept()
c.settimeout(5)
pid = "00112233-4455-6677-8899-aabbccddeeff"
raw = bytes.fromhex(pid.replace("-", ""))
spawn = {"t":"spawn","id":pid,"path":"/bin/true","argv":["true"],"env":["PATH=/usr/bin:/bin"],"cwd":"/","stdin":"null-device"}
c.sendall((json.dumps(spawn, separators=(",", ":")) + "\\n").encode())
payload = bytes(range(256)) * 256
for _ in range(8):
    c.sendall(b"\\x00" + bytes([1]) + struct.pack("<I", len(payload)) + raw + payload)
c.sendall((json.dumps({"t":"exit","id":pid,"status":7}, separators=(",", ":")) + "\\n").encode())
assert p.wait(timeout=5) == 7
assert os.path.getsize(${JSON.stringify(join(dir, "stdout"))}) == len(payload) * 8
`);
});

test("the static Span start trampoline builds with the same strict C warnings", { skip: !compiler() }, t => {
  const cc = compiler();
  const dir = mkdtempSync(join(tmpdir(), "span-start-shim-"));
  execFileSync(cc, ["-static", "-std=c11", "-O1", "-Wall", "-Wextra", "-Werror",
    join(source, "protocol.c"), join(source, "start.c"), "-o", join(dir, "start")]);
});
