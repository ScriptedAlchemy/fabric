import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { createWorkspaceServer } from "../federation/fabric/workspace-provider.mjs";

test("workspace shell runs ordinary commands and returns the status of a background job", { timeout: 10000 }, async () => {
  const stage = await mkdtemp(join(tmpdir(), "workspace-shell-"));
  const servers = [];
  const token = "workspace-shell-test-token";
  try {
    const providers = [];
    for (const name of ["build", "test"]) {
      const mount = join(stage, name);
      await mkdir(mount);
      const server = await createWorkspaceServer({ token, name, cpus: 1, workspaces: { [name]: mount } });
      servers.push(server);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      providers.push({ url: `http://127.0.0.1:${server.address().port}`, tokenFile: "token" });
    }
    await writeFile(join(stage, "token"), token);
    const config = join(stage, "session.json");
    await writeFile(config, JSON.stringify({ providers }));
    const shell = fileURLToPath(new URL("../scripts/fabric-workspace.mjs", import.meta.url));
    const child = spawn(process.execPath, [shell, "shell", config], { signal: AbortSignal.timeout(5000), stdio: "pipe" });
    const output = [];
    child.stdout.on("data", chunk => output.push(chunk));
    child.stderr.on("data", chunk => output.push(chunk));
    child.stdin.end(`workspaces
cd /workspace/build
printf 'build output' > artifact &
cd /workspace/test
printf 'test output' > artifact; exit 17 &
wait %1
cat artifact
wait %2
`);
    const [exitCode] = await once(child, "close");
    assert.equal(exitCode, 17, Buffer.concat(output).toString());
    assert.match(Buffer.concat(output).toString(), /^build\ntest\ntest output$/);
    assert.equal(await readFile(join(stage, "build/artifact"), "utf8"), "build output");
    assert.equal(await readFile(join(stage, "test/artifact"), "utf8"), "test output");
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => {
      server.cancelJobs();
      server.close(resolve);
      server.closeAllConnections();
    })));
    await rm(stage, { recursive: true, force: true });
  }
});
