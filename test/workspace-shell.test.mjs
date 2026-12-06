import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { localMembership } from "../packages/cli/src/local-membership.ts";

// Providers serve the built release, so these tests need `npm run build` first; a fresh clone skips them and says why.
const built = existsSync(new URL("../dist/node/mf-manifest.json", import.meta.url));
const shellTest = (name, options, run) => test(name, { ...options, skip: built ? false : "needs a built checkout: run npm run build" }, run);

async function workspaceShell(t, names, duplicate = false) {
  const stage = await mkdtemp(join(tmpdir(), "workspace-shell-"));
  const membership = localMembership(stage);
  const children = [];
  t.after(async () => {
    try {
      await Promise.all(children.map(({ child, exited }) => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        return exited.catch(() => {});
      }));
      await membership.close();
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  });
  for (const name of names) await mkdir(join(stage, name));
  const seedId = await membership.up(names[0], { [names[0]]: join(stage, names[0]) });
  if (names[1]) {
    await membership.join(names[0], names[1], {
      [duplicate ? names[0] : names[1]]: join(stage, names[1]),
    });
  }
  function shell(input) {
    const child = membership.shell(names[0], [], { signal: AbortSignal.timeout(12_000) });
    const exited = once(child, "close");
    void exited.catch(() => {});
    children.push({ child, exited });
    const stderr = [];
    child.stderr.on("data", chunk => stderr.push(chunk));
    if (input !== undefined) child.stdin.end(input);
    return { child, exited, stderr: () => Buffer.concat(stderr).toString() };
  }
  return { stage, seedId, shell, approve: () => membership.call(names[1], "approve", seedId, "--workspace-commands") };
}

shellTest("installed workspace shell routes background jobs to their owners and returns exit 17", { timeout: 20_000 }, async t => {
  const { stage, shell, approve } = await workspaceShell(t, ["build", "test"]);
  await approve();
  const { child, exited, stderr } = shell(`workspaces
cd /workspace/build
printf 'build output' > artifact &
cd /workspace/test
printf 'test output' > artifact; exit 17 &
wait %1
cat artifact
wait %2
`);
  const output = [];
  child.stdout.on("data", chunk => output.push(chunk));
  assert.equal((await exited)[0], 17, stderr());
  assert.equal(Buffer.concat(output).toString(), "build\ntest\ntest output");
  assert.equal(await readFile(join(stage, "build/artifact"), "utf8"), "build output");
  assert.equal(await readFile(join(stage, "test/artifact"), "utf8"), "test output");
});

shellTest("installed workspace shell identifies the destination and gives the exact approval command", { timeout: 20_000 }, async t => {
  const { seedId, shell } = await workspaceShell(t, ["build", "test"]);
  const { child, exited, stderr } = shell("cd /workspace/test\nprintf should-not-run\nexit\n");
  const output = [];
  child.stdout.on("data", chunk => output.push(chunk));
  assert.equal((await exited)[0], 1);
  assert.equal(output.length, 0);
  assert.match(stderr(), /test \(SHA256:[a-f0-9]{64}\) denied workspace commands/);
  assert.ok(stderr().includes(`fabric approve ${seedId} --workspace-commands\x60 on test.`), stderr());
});

shellTest("installed workspace shell refuses competing claims and never runs outside a workspace", { timeout: 20_000 }, async t => {
  const { shell } = await workspaceShell(t, ["build", "test"], true);
  const { child, exited, stderr } = shell("cd /workspace/build\ncd /tmp\nprintf should-not-run\nexit\n");
  const output = [];
  child.stdout.on("data", chunk => output.push(chunk));
  assert.equal((await exited)[0], 1);
  assert.equal(output.length, 0);
  assert.match(stderr(), /Workspace build is claimed by .*build .*test |Workspace build is claimed by .*test .*build /);
  assert.match(stderr(), /\/tmp belongs to no workspace/);
});

for (const action of ["exit", "kill %1\nwait %1"]) {
  shellTest(`installed workspace shell ${action.split("\n")[0]} stops a running background service`, { timeout: 20_000 }, async t => {
    const { stage, shell, approve } = await workspaceShell(t, ["build", "api"]);
    await approve();
    await writeFile(join(stage, "api/service.mjs"), `
      import { createServer } from 'node:http';
      const service = createServer((_request, response) => response.end('workspace service'));
      service.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + service.address().port));
    `);
    const { child, exited, stderr } = shell();
    const output = createInterface({ input: child.stdout });
    try {
      child.stdin.write("cd /workspace/api\nexec node service.mjs &\n");
      const [url] = await once(output, "line", { signal: AbortSignal.timeout(8000) });
      assert.equal(await (await fetch(url)).text(), "workspace service");
      child.stdin.end(`${action}\n`);
      assert.equal((await exited)[0], action === "exit" ? 0 : 130, stderr());
      await assert.rejects(fetch(url));
    } finally {
      output.close();
    }
  });
}
