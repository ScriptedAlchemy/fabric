// Replays the shell blocks of README.md's "Ways to drive it" section on two
// loopback providers in an empty directory, so a README command that stops
// working fails the suite. Each line runs under /bin/sh with the checkout's
// fabric bin first on PATH. Two changes keep it runnable here: free ports
// replace the README's, and fabric open gets --no-browser.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "node_modules/.bin");
const built = ["dist/node/mf-manifest.json", "dist/client/index.html"].filter(file => !existsSync(join(root, file)));

/** The fenced blocks of one kind between two headings, each with the prose index where it starts. */
function blocks(text, kind) {
  return [...text.matchAll(/^```(\w*)\n([\s\S]*?)^```$/gm)].filter(match => match[1] === kind).map(match => ({ at: match.index, body: match[2] }));
}

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise(done => server.once("listening", done));
  const { port } = server.address();
  await new Promise(done => server.close(done));
  return port;
}

function run(line, { cwd, env, input }) {
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", line], { cwd, env, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", reject);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    // A command that exits before reading its input closes the pipe; its exit status reports the failure.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
}

/** Starts a long-running line in its own process group and resolves with its output once `ready` matches. */
function background(line, ready, { cwd, env }) {
  const child = spawn("/bin/sh", ["-c", line], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const exited = new Promise(done => child.once("close", done));
  const started = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${line} printed no ready line within 30 s:\n${output}`)), 30_000);
    const look = chunk => {
      output += chunk;
      const match = ready.exec(output);
      if (match) { clearTimeout(timer); resolve(match); }
    };
    child.stdout.on("data", look);
    child.stderr.on("data", look);
    child.once("close", code => { clearTimeout(timer); reject(new Error(`${line} exited with ${code} before its ready line:\n${output}`)); });
  });
  return {
    started, exited, output: () => output,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, "SIGTERM"); } catch {}
      }
      await exited;
    },
  };
}

test("every command in README.md's Ways to drive it section runs as written", { skip: built.length > 0 && `the checkout is not built: missing ${built.join(", ")}. Run npm run build.`, timeout: 240_000 }, async t => {
  const readme = await readFile(join(root, "README.md"), "utf8");
  const section = readme.slice(readme.indexOf("\n## Ways to drive it\n"), readme.indexOf("\n## Benchmarks\n"));
  assert.ok(section.length > 100, "README.md has a Ways to drive it section before Benchmarks");
  const shellBlocks = blocks(section, "sh");
  const textBlocks = blocks(section, "text");
  const quoted = line => assert.ok(section.includes(line), `README.md quotes ${JSON.stringify(line)}`);

  const dir = await mkdtemp(join(tmpdir(), "fabric-readme-"));
  const running = [];
  t.after(async () => {
    await Promise.all(running.map(started => started.stop()));
    await rm(dir, { recursive: true, force: true });
  });
  const ports = new Map([["47401", String(await freePort())], ["47402", String(await freePort())]]);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, PWD: dir };
  delete env.FABRIC_HOME;
  for (const name of Object.keys(env)) if (name.startsWith("GIT_")) delete env[name];

  const seen = new Map();
  for (const block of shellBlocks) {
    for (let line of block.body.split("\n")) {
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      line = line.replace(/127\.0\.0\.1:(4740[12])/g, (_, port) => `127.0.0.1:${ports.get(port)}`);
      const command = /\bfabric (\w+)/.exec(line)?.[1] ?? line.split(" ")[0];
      const options = { cwd: dir, env };

      if (["up", "join"].includes(command)) {
        const provider = background(line, /^Fabric lab provider (\w+) (SHA256:\S+) at https:\/\/\S+$/m, options);
        running.push(provider);
        await provider.started;
      } else if (command === "share") {
        const share = background(line, /^Mount grants are issued to (.*)\. Each job gets its own grant/m, options);
        running.push(share);
        const [, recipients] = await share.started;
        assert.deepEqual(recipients.split(", ").length, 2, share.output());
        seen.set("share", share);
      } else if (command === "open") {
        const open = background(`${line} --no-browser`, /^(http:\/\/127\.0\.0\.1:\d+)\/\?guest#session=(\S+)$/m, options);
        running.push(open);
        const [, origin, token] = await open.started;
        const response = await fetch(`${origin}/api/providers`, { method: "POST", headers: { authorization: `Bearer ${token}`, origin } });
        const view = await response.json();
        assert.equal(response.status, 200, JSON.stringify(view));
        assert.deepEqual(view.providers.map(provider => `${provider.name} ${provider.state}`).sort(), ["alpha ready", "beta ready"]);
        assert.deepEqual(view.workspaces.map(workspace => `${workspace.path} ${workspace.owner}`), ["/workspace/alpha alpha", "/workspace/beta beta"]);
        const refused = await fetch(`${origin}/api/providers`, { method: "POST", headers: { origin } });
        assert.equal(refused.status, 401);
      } else if (/^[A-Z_]+=\$\(.*\)$/.test(line)) {
        const name = line.slice(0, line.indexOf("="));
        const result = await run(`${line}; printf %s "$${name}"`, options);
        assert.equal(result.code, 0, `${line}\n${result.stderr}`);
        assert.match(result.stdout, /^SHA256:[0-9a-f]{64}$/, `${line} sets ${name} to a provider ID`);
        env[name] = result.stdout;
      } else {
        // fabric shell reads the first text block after its own shell block.
        const input = command === "shell" ? textBlocks.find(text => text.at > block.at)?.body : undefined;
        const result = await run(line, { ...options, input });
        const key = command === "run" && line.includes("--mount") ? (seen.has("unshare") ? "mount after unshare" : "mount") : command;
        if (!seen.has(key)) seen.set(key, result);
        const refusal = key === "shell" || key === "mount after unshare";
        assert.equal(result.code, refusal ? 1 : 0, `${line}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
      }
    }
  }

  const ls = seen.get("ls");
  assert.match(ls.stdout, /^PROVIDER {2}STATE {2}ID {2}BACKENDS$/m);
  quoted("PROVIDER  STATE  ID  BACKENDS");
  for (const name of ["alpha", "beta"]) assert.match(ls.stdout, new RegExp(`^${name} {2}ready {2}SHA256:[0-9a-f]{64} {2}wasm\\S*process$`, "m"));

  const fleet = seen.get("run");
  assert.equal(fleet.stdout, "Linux aarch64\n");
  assert.match(fleet.stderr, /^fabric: receipt \{"job":/m);
  quoted("Linux aarch64");

  const batch = seen.get("batch");
  const batchOutput = "Linux aarch64\nhello from the fleet\nad2a542c84c7060f1f2ec92f6f7d2d675cf1fc8b47e0c75071d86380efabbb53  -\n";
  assert.equal(batch.stdout, batchOutput);
  quoted(batchOutput);
  assert.match(batch.stderr, /^#1 exit 0 · (alpha|beta) · (native-vm|wasm) · receipt \{/m);
  assert.match(batch.stderr, /^3 done, 0 failed, 0 queued · [\d.]+ s$/m);
  quoted("3 done, 0 failed, 0 queued");

  const shell = seen.get("shell");
  const shellOutput = "alpha\nbeta\n[1] running /workspace/alpha sh build.sh\n[2] running /workspace/beta sh build.sh\nbuilt alpha\nbuilt beta\n";
  const shellRefusal = "fabric: /tmp belongs to no workspace. Workspaces: /workspace/alpha, /workspace/beta.\n";
  assert.equal(shell.stdout, shellOutput);
  assert.equal(shell.stderr, shellRefusal);
  quoted(shellOutput + shellRefusal);

  const digest = "b61615b47ab1b62743b0642135c062e870cd335de57a22ebe88487911ebac4ef  /work/input.bin";
  assert.equal(seen.get("mount").stdout, `${digest}\n`);
  assert.match(seen.get("mount").stderr, /"fallback":\{"from":"native-vm","why":"A native-vm guest cannot mount a Fabric export yet"\}|"kind":"wasm"/);
  quoted(digest);
  await seen.get("share").exited;
  const unshared = "fabric: refused · mount-denied · unknown export fixtures";
  assert.equal(seen.get("mount after unshare").stderr, `${unshared}\n`);
  quoted(unshared);
});
