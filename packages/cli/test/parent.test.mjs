import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { text } from "node:stream/consumers";

const command = `import { stopWithParent } from ${JSON.stringify(new URL("../src/parent.ts", import.meta.url).href)};
stopWithParent();
const alive = setInterval(() => {}, 1000);
process.once("SIGTERM", () => { clearInterval(alive); console.log("stopped cleanly"); });
console.log("ready " + process.pid);`;
const script = `const { spawn } = require("node:child_process");
spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(command)}], { stdio: ["ignore", "inherit", "inherit"] });
process.stdin.on("data", () => process.exit(0));`;

for (const [how, end] of [["is killed", parent => parent.kill("SIGKILL")], ["exits", parent => parent.stdin.write("exit")]]) {
  test(`a command stops when the script that started it ${how}`, async t => {
    const parent = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
    const [ready] = await once(parent.stdout, "data");
    const pid = Number(/^ready (\d+)/.exec(ready)[1]);
    t.after(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
    const output = Promise.all([text(parent.stdout), text(parent.stderr)]);
    end(parent);
    // Both pipes end only once the command, which inherited them, has exited.
    const [stdout, stderr] = await output;
    assert.match(stdout, /stopped cleanly/);
    assert.match(stderr, /^fabric: Stopping, because the process that started this command has ended\./m);
  });
}

const parentModule = JSON.stringify(new URL("../src/parent.ts", import.meta.url).href);

test("a command stops when the script that started it ended before the command loaded", async t => {
  const late = `const script = Number(process.env.SCRIPT);
while (process.ppid === script) await new Promise(done => setTimeout(done, 10));
const { stopWithParent } = await import(${parentModule});
process.once("SIGTERM", () => { console.log("stopped cleanly"); process.exit(); });
stopWithParent();
setInterval(() => {}, 1000);`;
  // The script leads its own process group, as one started from a terminal or by another program does.
  const parent = spawn(process.execPath, ["-e", `const child = require("node:child_process").spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(late)}],
    { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, SCRIPT: String(process.pid) } });
  process.stdout.write("pid " + child.pid + "\\n", () => process.exit(0));`], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const [first] = await once(parent.stdout, "data");
  t.after(() => { try { process.kill(Number(/^pid (\d+)/.exec(first)[1]), "SIGKILL"); } catch {} });
  assert.match(await text(parent.stdout), /stopped cleanly/);
});

test("a command stays when the first process of its pipeline ended and its shell runs on", async () => {
  const command = `const { stopWithParent } = await import(${parentModule});
process.stdin.resume();
await new Promise(done => process.stdin.once("end", done));
stopWithParent();
setTimeout(() => { console.log("still running"); process.exit(); }, 2500);`;
  // With job control, the pipeline's first process leads the group.
  const shell = spawn("/bin/bash", ["-c", 'set -m; true | "$NODE" --input-type=module -e "$COMMAND"; echo shell ended'],
    { env: { ...process.env, NODE: process.execPath, COMMAND: command }, stdio: ["ignore", "pipe", "inherit"] });
  assert.equal(await text(shell.stdout), "still running\nshell ended\n");
});
