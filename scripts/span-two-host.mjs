// Run focused Span probes with a native guest on each of two physical Linux ARM64 hosts.
// Run on the origin; the second host must already have the same built checkout and Node.
// SSH must work without prompts. This starts isolated providers, not the installed services.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { isIPv4 } from "node:net";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { fabricHome } from "@fabric/provider/provider-identity";
import { stagingDirectory } from "../packages/cli/src/staging.ts";
import { peerCleanedUp, peerJoinCommand } from "./peer-staging.mjs";
import { shellQuote } from "./shell-quote.mjs";

const exec = promisify(execFile);
const { values: args } = parseArgs({ options: {
  build: { type: "string" }, "peer-build": { type: "string" }, peer: { type: "string" },
  "peer-node": { type: "string", default: "node" }, "peer-listen": { type: "string" },
  "image-variant": { type: "string", default: "arm64" },
  "persistent-probe": { type: "string" },
  "workload-archive": { type: "string" },
  listen: { type: "string" }, probes: {
    type: "string", default: fileURLToPath(new URL("../native/span/test/two-host", import.meta.url)),
  }, out: { type: "string" },
} });
for (const key of ["build", "peer-build", "peer", "peer-listen", "listen", "probes", "out"]) {
  if (!args[key]) throw new Error(`Pass --${key}.`);
}
assert.match(args.peer, /^(?:[\w.-]+@)?[\w][\w.-]*$/);
for (const endpoint of [args.listen, args["peer-listen"]]) {
  assert.ok(isIPv4(endpoint) && !endpoint.startsWith("127.") && endpoint !== "0.0.0.0",
    `Expected a specific non-loopback IPv4 address, got ${endpoint}`);
}
assert.notEqual(args.listen, args["peer-listen"]);
assert.ok(["arm64", "arm64-64k"].includes(args["image-variant"]), "Expected --image-variant arm64 or arm64-64k");

const out = resolve(args.out);
const scratch = await mkdtemp(join(await stagingDirectory(fabricHome(), "span-two-host"), "run-"));
const shared = join(scratch, "share");
const home = join(scratch, "home");
const cliPath = "packages/cli/dist/cli/main.mjs";
const imageDir = `build/native-vm/${args["image-variant"]}`;
const nativeDir = "dist/node/native";
const artifacts = [cliPath, "dist/span/linux-arm64/fabric-span", "dist/span/manifest.json",
  `${nativeDir}/manifest.json`, `${nativeDir}/linux-arm64/fabric-rdma`, `${nativeDir}/linux-arm64/fabric-peer-link.node`,
  `${imageDir}/Image`, `${imageDir}/initramfs.cpio.gz`, `${imageDir}/manifest.json`];
const bootIdPath = "/proc/sys/kernel/random/boot_id";
const physicalArm64 = 'test "$(uname -sm)" = "Linux aarch64"; test "$(systemd-detect-virt || :)" = none';
const cli = join(resolve(args.build), cliPath);
const id = randomUUID().slice(0, 8);
const origin = `span-a-${id}`, peer = `span-b-${id}`, share = `span-check-${id}`;
const sshArgs = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=5",
  "-o", "ServerAliveCountMax=2", args.peer];
const remote = command => exec("ssh", [...sshArgs, command]);
const env = { ...process.env, FABRIC_HOME: home, FABRIC_NATIVE_IMAGE_DIR: imageDir };
delete env.UNKERNEL_BUILD_DIR;
const children = [];
const completions = [];
let interrupted = false;

function start(command, argv, { ready: pattern, label = argv[0], ...options }) {
  if (interrupted) throw new Error("Interrupted");
  const child = spawn(command, argv, options);
  children.push(child);
  child.stdin?.on("error", () => {});
  let stdout = "", stderr = "", reports = "";
  const ready = Promise.withResolvers();
  ready.promise.catch(() => {});
  child.stdout.setEncoding("utf8").on("data", data => {
    stdout += data;
    if (pattern?.test(stdout)) ready.resolve();
  });
  child.stderr.setEncoding("utf8").on("data", data => { stderr += data; });
  child.stdio[3]?.setEncoding("utf8").on("data", data => { reports += data; });
  const done = new Promise((resolve, reject) => {
    child.once("error", error => { ready.reject(error); reject(error); });
    child.once("close", (code, signal) => {
      ready.reject(new Error(`${label} stopped before readiness: ${stderr.trim()}`));
      resolve({ code, signal, stdout, stderr, reports });
    });
  });
  done.catch(() => {});
  completions.push(done);
  const waitReady = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`${label} did not report readiness: ${stderr.trim()}`)), 60_000);
    try {
      await Promise.race([ready.promise, new Promise((_, reject) =>
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }))]);
    } finally {
      clearTimeout(timer);
    }
  };
  return { child, done, waitReady };
}

function fabric(argv, ready, stdio = ["ignore", "pipe", "pipe"]) {
  return start(process.execPath, [cli, ...argv], { env, stdio, ready });
}
const readiness = /^Fabric .* at https:\/\/\d+(?:\.\d+){3}:\d+\r?$/m;
const hasNames = (list, ...names) => names.every(name => list.includes(name));
const hash = buffer => createHash("sha256").update(buffer).digest("hex");
const status = ({ code, signal }) => code ?? signal;
let joining;
let imageHash;
let ownsOutput = false;

async function run(arm, file) {
  const dest = join(out, `${basename(file, ".sh")}.${arm}`);
  const common = ["--cpus", "5", "--memory-mib", "4096", "--deadline", "60s", "--mount", `${share}:/work`];
  const command = ["--", "/bin/sh", `/work/${file}`];
  // Descriptor 3 takes the run's reports, including its JSON receipt.
  const argv = arm === "plain" ? ["run", "--preset", "fleet", "--report-fd", "3", ...common, ...command] :
    ["span", "--provider", origin, "--provider", peer, "--origin", origin, "--backend", "native-vm", "--report-fd", "3",
      "--record", `${dest}.processes.jsonl`, ...common, "--env", `FABRIC_SPAN=${arm === "auto" ? "" : "local"}`,
      "--env", `SPAN_CASE=${arm}`, ...command];
  const invocation = fabric(argv, undefined, ["ignore", "pipe", "pipe", "pipe"]);
  // An incomplete probe has no verdict. Bound its resource use independently of the measurements.
  const watchdog = setTimeout(() => invocation.child.kill("SIGKILL"), 180_000);
  const result = await invocation.done.finally(() => clearTimeout(watchdog));
  await writeFile(`${dest}.out`, result.stdout);
  await writeFile(`${dest}.err`, result.stderr);
  await writeFile(`${dest}.reports`, result.reports);
  const line = result.reports.split("\n").find(line => line.startsWith("fabric: receipt "));
  assert.ok(line, `Missing ${arm} receipt: ${result.reports}${result.stderr}`);
  const receipt = JSON.parse(line.slice("fabric: receipt ".length));
  if (arm === "plain") assert.equal(receipt.provider.name, origin);
  else {
    assert.ok(hasNames(receipt.members.map(member => member.provider.name), origin, peer));
    assert.equal(receipt.members.length, 2);
    assert.notEqual(receipt.members[0].provider.id, receipt.members[1].provider.id);
    assert.ok(receipt.members.find(member => member.provider.name === peer).transfers.some(
      transfer => transfer.kind === "job" && transfer.links.some(
        link => link.sender === args.listen && link.receiver === args["peer-listen"])),
    "The peer's job receipt must name both wired endpoints");
    const processes = (await readFile(`${dest}.processes.jsonl`, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
    const placed = processes.filter(process => process.provider.name === peer);
    if (result.code === 0) {
      assert.equal(placed.length > 0, arm !== "local", `${file}: unexpected placement for the ${arm} arm`);
      if (arm === "auto") {
        const usedLoad = /(?:^|,)busy:[1-9]/.test(
          result.stderr.match(new RegExp(`member=${origin} .* reasons=(\\S+)`))?.[1] ?? "");
        assert.ok(usedLoad, `${file}: no placement by load reported`);
      }
      if (file === "stub-teardown.sh" && arm === "remote") {
        assert.ok(placed.some(process => process.argv0 === "/bin/sh" && process.exit.signal === 9),
          "The process receipt must report SIGKILL on the peer after killing its origin stub");
      }
    }
  }
  for (const entry of receipt.members ?? [receipt]) {
    assert.equal(entry.backend?.kind, "native-vm");
    assert.equal(entry.backend?.hypervisor, "kvm");
    assert.equal(entry.backend?.nativeLinuxImage, imageHash);
  }
  console.log(`${file} ${arm} exit=${status(result)}\n${result.stdout.trimEnd()}`);
  return { arm, file, code: status(result), receipt };
}

const interrupt = () => {
  interrupted = true;
  joining?.child.stdin.end();
  for (const child of children) if (child !== joining?.child) child.kill("SIGTERM");
};
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => {
  process.exitCode = 1;
  interrupt();
});
try {
  await mkdir(out);
  ownsOutput = true;
  const files = (await readdir(args.probes)).filter(name => /^[\w-]+\.sh$/.test(name)).sort();
  assert.ok(files.length, "No probes found");
  await mkdir(shared);
  await Promise.all(files.map(file => copyFile(join(args.probes, file), join(shared, file))));
  const workloadArchive = args["workload-archive"] && join(shared, "workload.tar");
  if (workloadArchive) await copyFile(args["workload-archive"], workloadArchive);
  const probes = Object.fromEntries(await Promise.all(files.map(async file => [file, hash(await readFile(join(shared, file)))])));
  const [local, other] = await Promise.all([
    exec("sh", ["-ec", `${physicalArm64}; hostname`]).then(async ({ stdout }) => ({
      hostname: stdout.trim(), machine: hash(await readFile("/etc/machine-id")),
      boot: (await readFile(bootIdPath, "utf8")).trim(),
      artifacts: await Promise.all(artifacts.map(async path => hash(await readFile(join(args.build, path))))),
    })),
    remote(`set -e; ${physicalArm64}; cd ${shellQuote(args["peer-build"])}; hostname; cat ${bootIdPath}; sha256sum /etc/machine-id ${artifacts.map(shellQuote).join(" ")}`)
      .then(({ stdout }) => {
        const [hostname, boot, machine, ...artifacts] = stdout.trim().split("\n").map(line => line.split(/\s+/)[0]);
        return { hostname, boot, machine, artifacts };
      }),
  ]);
  assert.notEqual(local.machine, other.machine, "Two distinct physical hosts are required");
  assert.notEqual(local.boot, other.boot, "Both endpoints report the same running host kernel");
  assert.deepEqual(local.artifacts, other.artifacts, "The hosts must run the same build");
  imageHash = local.artifacts.at(-1);
  await writeFile(join(out, "hosts.json"), JSON.stringify({ artifacts, probes, imageDir, origin: { ...local, listen: args.listen, provider: origin },
    peer: { ...other, listen: args["peer-listen"], provider: peer } }, null, 2) + "\n");
  const up = fabric(["up", "--fabric-name", share, "--name", origin, "--listen", `${args.listen}:0`, "--no-announce"], readiness);
  await up.waitReady();
  const sharing = fabric(["share", shared, "--as", share, "--allow-all-members", "--ttl", "1h"], /\n/);
  await sharing.waitReady();
  const records = [];
  // Only the origin is enrolled here: the unpinned fleet command cannot choose the other host.
  for (const file of files) records.push(await run("plain", file));
  const invite = join(scratch, "invite");
  const issued = await fabric(["invite", "--out", invite]).done;
  assert.equal(issued.code, 0, issued.stderr);
  const joinCommand = peerJoinCommand({ build: args["peer-build"], node: args["peer-node"], cli: cliPath,
    imageDir, label: "span-two-host", name: peer, listen: `${args["peer-listen"]}:0` });
  const encodedInvite = (await readFile(invite)).toString("base64");
  await rm(invite);
  joining = start("ssh", [...sshArgs, joinCommand],
    { stdio: ["pipe", "pipe", "pipe"], ready: readiness, label: "peer join" });
  joining.child.stdin.write(encodedInvite + "\n");
  await joining.waitReady();
  const membership = await fabric(["ls"]).done;
  assert.equal(membership.code, 0, membership.stderr);
  assert.ok(hasNames(membership.stdout, origin, peer), membership.stdout);
  await writeFile(join(out, "membership.txt"), membership.stdout);
  for (const file of files) {
    for (const arm of file === "auto-placement.sh" ? ["local", "auto"] : ["local", "remote"]) records.push(await run(arm, file));
  }
  if (args["persistent-probe"]) {
    const outcome = await start(process.execPath, [resolve(args["persistent-probe"]), resolve(args.build), origin, peer, share],
      { env: { ...env, ...(workloadArchive && {
        FABRIC_WORKLOAD_SHA256: hash(await readFile(workloadArchive)),
      }) }, stdio: ["ignore", "pipe", "pipe"] }).done;
    await writeFile(join(out, "persistent.json"), outcome.stdout);
    await writeFile(join(out, "persistent.err"), outcome.stderr);
    assert.equal(outcome.code, 0, outcome.stderr);
    const result = JSON.parse(outcome.stdout);
    const member = result.report.members.find(member => member.provider.name === peer);
    assert.equal(member.backend.nativeLinuxImage, imageHash);
    assert.ok(member.transfers.some(transfer => transfer.kind === "job" &&
      transfer.links.some(link => link.sender === args.listen && link.receiver === args["peer-listen"])));
  }
  await writeFile(join(out, "runs.json"), JSON.stringify(records, null, 2) + "\n");
  if (records.some(record => record.code !== 0)) process.exitCode = 1;
} finally {
  interrupt();
  const escalated = [];
  const timer = setTimeout(() => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null || !child.pid) continue;
      escalated.push(child.pid);
      child.kill("SIGKILL");
    }
  }, 20_000);
  const settled = await Promise.allSettled(completions).finally(() => clearTimeout(timer));
  const peerExit = joining && await joining.done.catch(() => undefined);
  const peerClean = peerExit && peerCleanedUp(peerExit);
  try {
    if (ownsOutput) await writeFile(join(out, "cleanup.json"), JSON.stringify({ escalated, peerClean: joining ? !!peerClean : null }) + "\n");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  if (escalated.length || (joining && !peerClean) || settled.some(item => item.status === "rejected")) process.exitCode = 1;
}
