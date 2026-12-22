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
