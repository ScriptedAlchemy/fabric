import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseReceiptJson } from "@fabric/contract";
import MarkdownIt from "markdown-it";

const root = fileURLToPath(new URL("../", import.meta.url));
const built = existsSync(join(root, "dist/node/mf-manifest.json"));
const execute = promisify(execFile);
const tokens = new MarkdownIt().parse(readFileSync(join(root, "README.md"), "utf8"), {});

function codeBlocks(heading, language) {
  const start = tokens.findIndex((token, index) => token.type === "heading_open" && tokens[index + 1].content === heading);
  assert.notEqual(start, -1, `Missing README section ${heading}`);
  const end = tokens.findIndex((token, index) => index > start && token.type === "heading_open");
  const blocks = tokens.slice(start + 1, end < 0 ? undefined : end).filter(token => token.type === "fence" && token.info === language);
  assert.ok(blocks.length, `Missing ${language} example in README section ${heading}`);
  return blocks.map(block => block.content.trimEnd());
}

function receipt(json) {
  const parsed = parseReceiptJson(json);
  assert.ok(parsed.ok, JSON.stringify(parsed.error));
  assert.equal(parsed.value.kind, "guest");
  return parsed.value;
}

test("the README multi-machine examples work with two loopback providers", {
  timeout: 90_000, skip: built ? false : "needs a built checkout: run npm run build",
}, async t => {
  const cwd = await mkdtemp(join(tmpdir(), "fabric-readme-"));
  const children = [];
  t.after(async () => {
    try {
      for (const { child, exited } of children.reverse()) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
        try { await exited.catch(() => {}); } finally { clearTimeout(timer); }
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
  const env = { ...process.env, PATH: join(root, "node_modules/.bin") + delimiter + process.env.PATH };
  const run = command => execute("/bin/sh", ["-ec", command], { cwd, env, timeout: 45_000 });

  function start(command, input) {
    const child = spawn("/bin/sh", ["-ec", command], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const exited = once(child, "close");
    void exited.catch(() => {});
    children.push({ child, exited });
    child.stdin.end(input);
    async function ready(pattern) {
      const stop = new AbortController();
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(20_000)]);
      try {
        for (;;) {
          const found = stdout.match(pattern);
          if (found) return found;
          await Promise.race([
            once(child.stdout, "data", { signal }),
            exited.then(([code]) => { throw new Error(`Example exited ${code}\n${stdout}${stderr}`); }),
          ]);
        }
      } finally {
        stop.abort();
      }
    }
    return { ready, result: async () => ({ code: (await exited)[0], stdout, stderr }) };
  }

  const [setup] = codeBlocks("Ways to drive it", "sh");
  await run(setup);
  const [enroll] = codeBlocks("More machines", "sh");
  const [up, invite, joinMember, list] = enroll.split("\n");
  const listen = command => {
    assert.match(command, /--listen 127\.0\.0\.1:\d+ --no-announce/);
    return command.replace(/--listen 127\.0\.0\.1:\d+/, "--listen 127.0.0.1:0").replace(" fabric ", " exec fabric ");
  };
  const [, alpha] = await start(listen(up)).ready(/^Fabric lab provider alpha (SHA256:[a-f0-9]{64}) at https:\/\/127\.0\.0\.1:\d+\n/m);
  assert.match((await run(invite)).stdout, /^Wrote a one-use invite to lab\.invite\n$/);
  const [, beta] = await start(listen(joinMember)).ready(/^Fabric lab provider beta (SHA256:[a-f0-9]{64}) at https:\/\/127\.0\.0\.1:\d+\n/m);
  // BACKENDS lists native-vm only where the provider's own native probe passed.
  const listed = (await run(list)).stdout.trimEnd().split("\n");
  assert.equal(listed[0], "PROVIDER  STATE  ID  BACKENDS");
  assert.match(listed[1], new RegExp(`^alpha  ready  ${alpha}  wasm,(?:native-vm,)?process$`));
  assert.match(listed[2], new RegExp(`^beta  ready  ${beta}  wasm,(?:native-vm,)?process$`));
  const members = new Map([[alpha, "alpha"], [beta, "beta"]]);
  const boundReceipt = line => {
    const parsed = receipt(line);
    assert.equal(parsed.provider.name, members.get(parsed.provider.id));
    return parsed;
  };

  const [batchBlock] = codeBlocks("A batch", "sh");
  const [runGuest, runBatch] = batchBlock.split("\n");
  const first = await run(runGuest);
  const firstReceipt = boundReceipt(first.stderr.trimEnd().replace(/^fabric: receipt /, ""));
  const arch = firstReceipt.backend.kind === "native-vm" && process.arch === "x64" ? "x86_64" : "aarch64";
  assert.equal(first.stdout, `Linux ${arch}\n`);
  const batch = await run(runBatch);
  assert.equal(batch.stderr, "");
  const lines = batch.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 7, batch.stdout);
  for (const [index, expected] of ["first", "second", "third"].entries()) {
    const row = new RegExp(`^#${index + 1} exit 0 · (alpha|beta) · (wasm|native-vm) · receipt (.+)$`).exec(lines[index * 2]);
    assert.ok(row, batch.stdout);
    const [, provider, backend, json] = row;
    const actual = boundReceipt(json);
    assert.equal(actual.provider.name, provider);
    assert.equal(actual.backend.kind, backend);
    assert.equal(lines[index * 2 + 1], `#${index + 1} ${provider} stdout | ${expected}`);
  }
  assert.match(lines.at(-1), /^3 done, 0 failed, 0 queued · \d+\.\d{2} s$/);

  const [shellBlock] = codeBlocks("One shell across worktrees", "sh");
  const [input] = codeBlocks("One shell across worktrees", "text");
  const shell = await start(shellBlock.replace(" fabric shell", " exec fabric shell"), input + "\n").result();
  assert.equal(shell.code, 1, shell.stderr);
  assert.ok(shell.stdout.startsWith(`Approved ${alpha} for workspace commands on this provider\nalpha\nbeta\n`), shell.stdout);
  assert.match(shell.stdout, /^\[1\] (?:running|0) \/workspace\/alpha sh build\.sh$/m);
  assert.match(shell.stdout, /^\[2\] (?:running|0) \/workspace\/beta sh build\.sh$/m);
  assert.match(shell.stdout, /^built alpha$/m);
  assert.match(shell.stdout, /^built beta$/m);
  assert.equal(shell.stderr, "fabric: /tmp belongs to no workspace. Workspaces: /workspace/alpha, /workspace/beta.\n");

  const [shareBlock] = codeBlocks("Share a directory", "sh");
  const [share, mount, unshare] = shareBlock.split("\n");
  const exportProcess = start(share.replace(" fabric ", " exec fabric "));
  await exportProcess.ready(/^Mount grants are issued to every member,/m);
  const mounted = await run(mount);
  const digest = createHash("sha256").update(await readFile(join(cwd, "fixtures/input.bin"))).digest("hex");
  assert.deepEqual(mounted.stdout.trimEnd().split(/\s+/), [digest, "/work/input.bin"]);
  const mountedReceipt = boundReceipt(mounted.stderr.trimEnd().replace(/^fabric: receipt /, ""));
  assert.equal(mountedReceipt.backend.kind, "wasm");
  assert.equal((await run(unshare)).stdout, 'Stopped exporting "fixtures".\n');
  const closed = await exportProcess.result();
  assert.equal(closed.code, 0, closed.stderr);
  await assert.rejects(run(mount), { code: 1, stderr: "fabric: refused · mount-denied · unknown export fixtures\n" });
});
