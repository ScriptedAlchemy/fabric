import "./private-home.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readlink, watch, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { cliPath, fixtureInvite, peerStagingFixture } from "./peer-staging-fixture.mjs";

const exec = promisify(execFile);
const script = fileURLToPath(new URL("../scripts/span-two-host.mjs", import.meta.url));
const artifacts = [cliPath, "dist/span/linux-arm64/fabric-span", "dist/span/manifest.json",
  "dist/node/native/manifest.json", "dist/node/native/linux-arm64/fabric-rdma", "dist/node/native/linux-arm64/fabric-peer-link.node",
  "build/native-vm/arm64/Image", "build/native-vm/arm64/initramfs.cpio.gz", "build/native-vm/arm64/manifest.json"];
const physical = process.platform === "linux" && process.arch === "arm64" &&
  await exec("sh", ["-c", "systemd-detect-virt || :"]).then(({ stdout }) => stdout.trim() === "none", () => false);

test("a two-host Span run stages and cleans up both sides through real Bash",
  { skip: !physical && "needs a physical Linux ARM64 host" }, async t => {
    const { root, build, peerBuild, bin, home, env, checkCleanup } = await peerStagingFixture(t, "span-two-host", `
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
const [verb, ...args] = process.argv.slice(2);
const value = name => args[args.indexOf(name) + 1];
const { FABRIC_HOME: home, TMPDIR, FIXTURE_LOG: log, FIXTURE_TRIAL: trial } = process.env;
const state = join(home, "name");
if (verb === "up" || verb === "share") {
  if (verb === "up") {
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(state, value("--name"));
  } else {
    const directory = args[0];
    writeFileSync(log + ".share", JSON.stringify({ directory, mode: statSync(join(directory, "..")).mode & 0o777,
      ambient: readdirSync(TMPDIR), files: readdirSync(directory) }));
  }
  process.on("SIGTERM", () => { statSync(home); process.exit(0); });
  console.log(verb === "up" ? "Fabric fixture at https://10.0.0.1:1" : "Exporting fixture");
  setInterval(() => {}, 30_000);
} else if (verb === "invite") {
  writeFileSync(args[1], ${JSON.stringify(fixtureInvite)}, { mode: 0o600 });
} else if (verb === "ls") {
  console.log(readFileSync(state, "utf8") + " " + JSON.parse(readFileSync(log + ".peer", "utf8")).name);
} else {
  if (verb === "span" && trial === "interrupt") {
    writeFileSync(log + ".pending", String(process.ppid));
    renameSync(log + ".pending", log + ".command-started");
    setInterval(() => {}, 30_000);
  }
  const origin = { name: readFileSync(state, "utf8"), id: "origin" };
  const image = createHash("sha256").update(readFileSync(fileURLToPath(new URL("../../../../build/native-vm/arm64/manifest.json", import.meta.url)))).digest("hex");
  const backend = { kind: "native-vm", hypervisor: "kvm", nativeLinuxImage: image };
  let receipt = { provider: origin, backend };
  if (verb === "span") {
    const peer = { name: JSON.parse(readFileSync(log + ".peer", "utf8")).name, id: "peer" };
    const remote = args.includes("SPAN_CASE=remote");
    writeFileSync(value("--record"), remote ? JSON.stringify({ provider: peer }) + "\\n" : "");
    receipt = { members: [{ provider: origin, backend }, { provider: peer, backend,
      transfers: [{ kind: "job", links: [{ sender: "10.0.0.1", receiver: "10.0.0.2" }] }] }] };
  }
  console.log("fixture probe ran");
  writeFileSync(Number(value("--report-fd")), "fabric: receipt " + JSON.stringify(receipt) + "\\n");
}
`);
    const probes = join(root, "probes");
    await mkdir(probes);
    await writeFile(join(probes, "probe.sh"), "exit 0\n");
    const hashes = await Promise.all(artifacts.map(async path => {
      const file = join(build, path);
      if (path !== cliPath) {
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, path);
      }
      return createHash("sha256").update(await readFile(file)).digest("hex");
    }));
    await writeFile(join(root, "probe"), ["remote-host", "remote-boot", "remote-machine", ...hashes].join("\n") + "\n");
    for (const [trial, diagnostic] of [["success"], ["setup-failure", /fixture invite decode failed/],
      ["join-failure", /fixture join refused/], ["interrupt", true]]) {
      const out = join(root, trial);
      const controller = new AbortController();
      const started = trial === "interrupt" && (async () => {
        for await (const { filename } of watch(root, { signal: controller.signal })) {
          if (filename === "interrupt.command-started") return;
        }
      })();
      const invocation = exec(process.execPath, [script, "--build", build, "--peer-build", peerBuild, "--peer", "fixture-peer",
        "--peer-node", join(bin, "peer-node"), "--listen", "10.0.0.1", "--peer-listen", "10.0.0.2", "--probes", probes, "--out", out],
      { cwd: root, env: env(trial) });
      const outcome = invocation.catch(error => error);
      if (started) {
        try {
          await Promise.race([started, outcome.then(result => assert.fail(result.stderr))]);
          const pid = invocation.child.pid;
          assert.equal(await readFile(out + ".command-started", "utf8"), String(pid));
          assert.equal(await readlink("/proc/" + pid + "/cwd"), root);
          const argv = (await readFile("/proc/" + pid + "/cmdline", "utf8")).split("\0");
          assert.equal(argv[1], script);
          assert.ok(argv.includes(out));
          invocation.child.kill("SIGTERM");
        } finally {
          controller.abort();
        }
      }
      const result = await outcome;
      assert.equal(result.code ?? 0, diagnostic ? 1 : 0, result.stderr);
      if (trial === "interrupt") {
        assert.deepEqual(JSON.parse(await readFile(join(out, "cleanup.json"), "utf8")), { escalated: [], peerClean: true });
      } else if (diagnostic) assert.match(result.stderr, diagnostic);
      else {
        assert.match(result.stdout, /probe\.sh remote exit=0\nfixture probe ran/);
        assert.deepEqual(JSON.parse(await readFile(join(out, "cleanup.json"), "utf8")), { escalated: [], peerClean: true });
      }
      const live = JSON.parse(await readFile(out + ".share", "utf8"));
      assert.equal(dirname(dirname(live.directory)), join(home, "staging", "span-two-host"));
      assert.equal(live.mode, 0o700);
      assert.deepEqual(live.ambient, []);
      assert.deepEqual(live.files, ["probe.sh"]);
      await checkCleanup(trial, { joined: trial !== "setup-failure", stopped: !diagnostic || trial === "interrupt" });
    }
  });
