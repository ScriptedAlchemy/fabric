import "./private-home.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import test from "node:test";

const source = fileURLToPath(new URL("../native/span/shim/", import.meta.url));
const fixtures = fileURLToPath(new URL("./fixtures/", import.meta.url));
const cc = process.env.CC ?? "cc";
const unavailable = process.platform !== "linux" ? "needs Linux"
  : spawnSync(cc, ["--version"]).status !== 0 ? "needs a C compiler"
  : spawnSync("python3", ["--version"]).status !== 0 ? "needs python3" : false;
const sanitize = ["-fsanitize=address,undefined", "-fno-sanitize-recover=all", "-fno-omit-frame-pointer", "-no-pie"];

test("the shipped stub and the supervisor name the same socket", () => {
  const name = (file, pattern) => readFileSync(new URL(`../native/span/${file}`, import.meta.url), "utf8").match(pattern)?.[1];
  const supervisor = name("supervisor_linux.go", /^const stubSocket = "@(.+)"$/m);
  assert.ok(supervisor);
  assert.equal(name("shim/protocol.c", /^#define SPAN_STUB_SOCKET "(.+)"$/m), supervisor);
  assert.doesNotMatch(readFileSync(new URL("../scripts/build-span.mjs", import.meta.url), "utf8"), /SPAN_STUB_SOCKET/);
});

for (const sanitized of [false, true]) {
  const variant = sanitized ? "with ASan and UBSan" : "statically linked";
  test(`the Span shims preserve framing, credentials and descriptor behavior ${variant}`, { skip: unavailable }, t => {
    const dir = mkdtempSync(join(tmpdir(), "span-shim-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    // Measure the stripped static artifact we ship in scripts/build-span.mjs.
    const flags = sanitized ? sanitize : ["-static", "-s"];
    if (sanitized) {
      const probe = join(dir, "probe.c");
      const bin = join(dir, "probe");
      writeFileSync(probe, "int main(void) { return 0; }\n");
      if (spawnSync(cc, [...flags, probe, "-o", bin]).status !== 0) {
        t.skip("C compiler and linker lack ASan or UBSan");
        return;
      }
      execFileSync(bin);
    }
    // Abstract socket names belong to the network namespace, which other runs of this test can share.
    const socket = `fabric-span-test-${randomUUID()}`;
    const compile = (name, ...extras) => {
      const bin = join(dir, [name, extras.length ? "wrapped" : ""].filter(Boolean).join("-"));
      execFileSync(cc, [...flags, "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", "-pthread", `-DSPAN_STUB_SOCKET="${socket}"`,
        join(source, "protocol.c"), join(source, `${name}.c`), ...extras, "-o", bin], { stdio: "inherit" });
      return bin;
    };
    const stub = compile("stub");
    const start = compile("start");
    // Every offloaded process executes these files, so a frame buffer must not sit in their data segment.
    if (!sanitized) for (const bin of [stub, start]) assert.ok(statSync(bin).size < 1024 * 1024, `${bin} is ${statSync(bin).size} bytes`);
    const wrappedStub = compile("stub", join(fixtures, "span-shim-stub.c"), "-Wl,--wrap=read,--wrap=write");
    const wrappedStart = compile("start", join(fixtures, "span-shim-start.c"),
      "-Wl,--wrap=geteuid,--wrap=getegid,--wrap=setuid,--wrap=setgid,--wrap=setgroups,--wrap=umask,--wrap=setrlimit,--wrap=execve");
    execFileSync("python3", [join(fixtures, "span-shim.py"), stub, start, wrappedStub, wrappedStart, socket], { stdio: "inherit" });
  });
}
