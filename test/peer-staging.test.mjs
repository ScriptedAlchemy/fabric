import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { peerCleanedUp, peerJoinCommand } from "../scripts/peer-staging.mjs";

const exec = promisify(execFile);
const build = fileURLToPath(new URL("../", import.meta.url));
const supervisor = String.raw`
import ctypes, json, os, signal, subprocess, sys

if ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) != 0:
    raise OSError(ctypes.get_errno(), "PR_SET_CHILD_SUBREAPER")

command, output = sys.argv[1:]
peer = subprocess.Popen(["bash", "-c", command], stdin=subprocess.PIPE,
    stdout=subprocess.PIPE, stderr=subprocess.PIPE)
pid = None
try:
    peer.stdin.write(b"Zml4dHVyZQ==\n")
    peer.stdin.flush()
    ready = peer.stdout.readline().split()
    if len(ready) != 2 or ready[0] != b"joined":
        raise RuntimeError(peer.stderr.read().decode())
    pid = int(ready[1])
    if output == "closed":
        peer.stdout.close()
        peer.stderr.close()
        peer.stdin.close()
        code, out, err = peer.wait(), b"", b""
    else:
        out, err = peer.communicate()
        code = peer.returncode
    leaked = False
    try:
        leaked = os.waitpid(pid, os.WNOHANG)[0] == 0
    except ChildProcessError:
        pass
    print(json.dumps(dict(code=code, stdout=out.decode(), stderr=err.decode(), leaked=leaked)))
finally:
    if peer.poll() is None:
        peer.terminate()
        peer.wait()
    if pid is not None:
        try:
            if os.waitpid(pid, os.WNOHANG)[0] == 0:
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
        except ChildProcessError:
            pass
`;

for (const [output, stubborn] of [["closed", true], ["open", true], ["open", false], ["closed", false]]) {
  test(`peer shutdown reaps a ${stubborn ? "TERM-ignoring" : "graceful"} provider with ${output} output readers`,
    { skip: process.platform !== "linux" && "needs Linux child subreaping" }, async t => {
      const root = await mkdtemp(join(tmpdir(), "peer-shutdown-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      const cli = join(root, "join.mjs");
      await writeFile(cli, `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const invite = process.argv[process.argv.indexOf("--invite-file") + 1];
assert.equal(readFileSync(invite, "utf8"), "fixture");
process.on("SIGTERM", () => {
  assert.equal(readFileSync(invite, "utf8"), "fixture");
  if (!${stubborn}) process.exit(0);
});
console.log("joined", process.pid);
setInterval(() => {}, 30_000);
`);
      const command = peerJoinCommand({ build, node: process.execPath, cli, imageDir: "build", label: "shutdown", name: "fixture", listen: "127.0.0.1:0" });
      const { stdout } = await exec("python3", ["-c", supervisor, command, output], { env: { ...process.env, FABRIC_HOME: root } });
      const result = JSON.parse(stdout);
      const left = await readdir(join(root, "staging", "shutdown"));
      assert.deepEqual({ leaked: result.leaked, left }, { leaked: false, left: [] }, stdout);
      if (output === "open") {
        assert.equal(peerCleanedUp(result), !stubborn);
        if (stubborn) assert.match(result.stderr, /peer provider needed SIGKILL/);
      }
      assert.equal(result.code, stubborn ? 1 : 0, stdout);
    });
}
