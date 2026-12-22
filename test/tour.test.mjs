// Replays the shell blocks of docs/tour.md on two loopback providers in an
// empty directory, so a tour command that stops working fails the suite.
// Each line runs under /bin/sh with the checkout's fabric bin first on PATH.
// Free ports replace the tour's, fabric open gets --no-browser, and Span
// startup uses the walkthrough's own budget.
import "./private-home.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseReceiptJson } from "@fabric/contract";
import { unixSocketUnavailable } from "../packages/cli/test/support/unix-socket.ts";
import { needsFederationBuild } from "./built-checkout.mjs";
import { jobReceipt } from "./job-receipt.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const bin = join(root, "node_modules/.bin");
// Let the test's watchdog bound the walkthrough instead of setting a second, shorter Span startup deadline.
const walkthroughMs = 240_000;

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

function run(line, { cwd, env, input, signal }) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/sh", ["-c", line], {
      cwd, env, detached: true, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const stop = () => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); } catch {}
      }
    };
    signal?.addEventListener("abort", stop, { once: true });
    child.on("error", reject);
    child.on("close", (code, exitSignal) => {
      signal?.removeEventListener("abort", stop);
      resolve({ code, signal: exitSignal, stdout, stderr });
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
  const exited = new Promise(done => child.once("close", code => done(code)));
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

test("every command in the docs/tour.md tour runs as written", { skip: unixSocketUnavailable || needsFederationBuild, timeout: walkthroughMs }, async t => {
  const section = await readFile(join(root, "docs/tour.md"), "utf8");
  const shellBlocks = blocks(section, "sh");
  const textBlocks = blocks(section, "text");
  const quoted = line => assert.ok(section.includes(line), `docs/tour.md quotes ${JSON.stringify(line)}`);

  const dir = await mkdtemp(join(tmpdir(), "fabric-tour-"));
  const running = [];
  t.after(async () => {
    await Promise.all(running.map(started => started.stop()));
    await rm(dir, { recursive: true, force: true });
  });
  // The section's one Node program runs from the directory as span.mjs, with the checkout's packages installed.
  const [program] = blocks(section, "js");
  assert.ok(program, "docs/tour.md shows the span program");
  const spanProgramSource = program.body.replace(/(\bopenSpan\(\s*\{)/, `$1 deadlineMs: ${walkthroughMs},`);
  assert.notEqual(spanProgramSource, program.body, "the tour passes options to openSpan");
  await writeFile(join(dir, "span.mjs"), spanProgramSource);
  await symlink(join(root, "node_modules"), join(dir, "node_modules"));
  const ports = new Map([["47401", String(await freePort())], ["47402", String(await freePort())]]);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, PWD: dir };
  delete env.FABRIC_HOME;
  for (const name of Object.keys(env)) if (name.startsWith("GIT_")) delete env[name];

  const seen = new Map();
  const members = new Map();
  /** The JSON receipt from job history or a batch status line, parsed and bound to a provider that `fabric up` or `fabric join` named. */
  const receipt = json => {
    const parsed = parseReceiptJson(json);
    assert.ok(parsed.ok, JSON.stringify(parsed.error));
    assert.equal(parsed.value.kind, "guest");
    assert.equal(parsed.value.provider.name, members.get(parsed.value.provider.id), json);
    return parsed.value;
  };
  // Every command in the tour runs with FABRIC_HOME=$PWD/.a, and a run's last line names its job.
  const runReceipt = stderr => receipt(JSON.stringify(jobReceipt(join(dir, ".a"), stderr)));
  for (const block of shellBlocks) {
    for (let line of block.body.split("\n")) {
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      line = line.replace(/127\.0\.0\.1:(4740[12])/g, (_, port) => `127.0.0.1:${ports.get(port)}`);
      const command = /\bfabric (\w+)/.exec(line)?.[1] ?? /\bnode (\S+)/.exec(line)?.[1] ?? line.split(" ")[0];
      const options = { cwd: dir, env, signal: t.signal };

      if (["up", "join"].includes(command)) {
        const provider = background(line, /^Fabric lab provider (\w+) (SHA256:\S+) at https:\/\/\S+$/m, options);
        running.push(provider);
        const [, name, id] = await provider.started;
        members.set(id, name);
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
        if (command === "span") line = line.replace(/\bfabric span\b/, `fabric span --deadline ${walkthroughMs}ms`);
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
  assert.deepEqual([...members.values()].sort(), ["alpha", "beta"]);
  for (const [id, name] of members) assert.match(ls.stdout, new RegExp(`^${name} {2}ready {2}${id} {2}wasm\\S*process$`, "m"));

  // A native VM reports the host's architecture; the Wasm guest is always aarch64.
  const arch = backend => backend.kind === "native-vm" && process.arch === "x64" ? "x86_64" : "aarch64";
  const fleet = seen.get("run");
  const fleetReceipt = runReceipt(fleet.stderr);
  assert.match(fleet.stderr, new RegExp(`\\nfabric: exit 0 · ${fleetReceipt.provider.name} ${fleetReceipt.backend.kind} · \\d+\\.\\d s · fabric explain [0-9a-f]{8}\\n$`));
  quoted("Its last line, on stderr, gives the guest's exit status, the provider and the backend, such as `fabric: exit 0 · ");
  assert.equal(fleet.stdout, `Linux ${arch(fleetReceipt.backend)}\n`);
  quoted("Linux aarch64");

  const span = seen.get("span");
  assert.equal(span.stdout, "hello from span\n");
  quoted("hello from span\n");
  const spanReceipt = jobReceipt(join(dir, ".a"), span.stderr);
  assert.equal(spanReceipt.kind, "span");
  assert.deepEqual(spanReceipt.exit, { status: 0 });
  assert.deepEqual(spanReceipt.members.map(member => [member.provider.name, member.backend.kind, member.processes]),
    [["alpha", "wasm", 1], ["beta", "wasm", 0]]);
  assert.match(span.stderr, /\nfabric: exit 0 · alpha, beta wasm · processes on 1 of 2 providers · \d+\.\d s · fabric explain [0-9a-f]{8}\n$/);
  quoted("Its last line ends `processes on 1 of 2 providers`");

  const spanProgram = seen.get("span.mjs");
  assert.equal(spanProgram.stdout, "0 1 2 3 4 5 6 7 8\naarch64 alpha beta\n", spanProgram.stderr);
  quoted("0 1 2 3 4 5 6 7 8\naarch64 alpha beta\n");

  const batch = seen.get("batch");
  // A provider short of memory may decline a job that the other one then runs. The batch reports that under the job.
  const lines = batch.stdout.trimEnd().split("\n").filter(line => !/^ {2}(?:alpha|beta) \(refused\): /.test(line));
  assert.equal(lines.length, 7, batch.stdout);
  assert.equal(batch.stderr, "");
  for (const [index, output] of ["Linux ARCH", "hello from the fleet", "ad2a542c84c7060f1f2ec92f6f7d2d675cf1fc8b47e0c75071d86380efabbb53  -"].entries()) {
    const row = new RegExp(`^#${index + 1} exit 0 · (alpha|beta) · (native-vm|wasm) · receipt (.+)$`).exec(lines[index * 2]);
    assert.ok(row, batch.stdout);
    const [, provider, backend, json] = row;
    const parsed = receipt(json);
    assert.equal(parsed.provider.name, provider);
    assert.equal(parsed.backend.kind, backend);
    if (backend === "wasm" && parsed.fallback) assert.equal(parsed.fallback.from, "native-vm");
    assert.equal(lines[index * 2 + 1], `#${index + 1} ${provider} stdout | ${output.replace("ARCH", arch(parsed.backend))}`);
    quoted(` stdout | ${output.replace("ARCH", "aarch64")}\n`);
  }
  assert.match(lines[6], /^3 done, 0 failed, 0 queued · \d+\.\d{2} s$/);
  quoted("3 done, 0 failed, 0 queued");

  const shell = seen.get("shell");
  const shellRefusal = "fabric: /tmp belongs to no workspace. Workspaces: /workspace/alpha, /workspace/beta.\n";
  const shellLines = shell.stdout.trimEnd().split("\n");
  assert.deepEqual(shellLines.slice(0, 2), ["alpha", "beta"], shell.stdout);
  // jobs prints "running" for a build still in progress and its exit code for one that finished.
  assert.match(shellLines[2], /^\[1\] (?:running|0) \/workspace\/alpha sh build\.sh$/, shell.stdout);
  assert.match(shellLines[3], /^\[2\] (?:running|0) \/workspace\/beta sh build\.sh$/, shell.stdout);
  assert.deepEqual(shellLines.slice(4).sort(), ["built alpha", "built beta"], shell.stdout);
  assert.equal(shell.stderr, shellRefusal);
  quoted("alpha\nbeta\n[1] running /workspace/alpha sh build.sh\n[2] running /workspace/beta sh build.sh\nbuilt alpha\nbuilt beta\n" + shellRefusal);

  const digest = "b61615b47ab1b62743b0642135c062e870cd335de57a22ebe88487911ebac4ef  /work/input.bin";
  const mount = seen.get("mount");
  assert.equal(mount.stdout, `${digest}\n`);
  const mountReceipt = runReceipt(mount.stderr);
  assert.equal(mountReceipt.backend.kind, fleetReceipt.backend.kind);
  const mountTransfers = mountReceipt.transfers.filter(transfer => transfer.kind === "mount");
  assert.deepEqual(mountTransfers.map(transfer => transfer.at), members.get(mountReceipt.provider.id) === "alpha" ? [] : ["/work"]);
  quoted(digest);
  assert.equal(seen.get("unshare").stdout, 'Stopped exporting "fixtures".\n');
  // fabric unshare ends the foreground fabric share, which exits 0.
  assert.equal(await seen.get("share").exited, 0, seen.get("share").output());
  const unshared = "fabric: refused · mount-denied · unknown export fixtures";
  const [job, refusal, exit, ...rest] = seen.get("mount after unshare").stderr.split("\n");
  assert.match(job, /^fabric: job [a-f0-9-]+ · guest · no automatic project mount$/);
  assert.equal(refusal, unshared);
  assert.match(exit, /^fabric: refused · .+ · \d+\.\d s · fabric explain [0-9a-f]{8}$/);
  assert.deepEqual(rest, [""]);
  quoted(unshared);
});
