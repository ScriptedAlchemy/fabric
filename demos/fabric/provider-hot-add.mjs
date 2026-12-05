// Boot a two-provider guest, start a third provider after exec, and online its
// reserved CPU through the public HTTP API. Requires Docker, a native pager,
// and a Federation dist built with the marked group CPU-online kernel.
//   node demos/fabric/provider-hot-add.mjs [dist] [learned|residency]
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { nodeRemotes } from "../../federation/node-remotes.mjs";
import { serve } from "../../federation/serve.mjs";
import { unpackMemberModels } from "../../federation/member-model.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const bundle = resolve(process.argv[2] ?? "dist");
const placement = process.argv[3] ?? "learned";
assert.ok(["learned", "residency"].includes(placement));
const kernel = await readFile(join(bundle, "node/unkernel.wasm"));
const digest = createHash("sha256").update(kernel).digest("hex");
const counterBuild = spawnSync("docker", [
  "run", "--rm", "-i", "--platform", "linux/arm64", "node:26.13.1-bookworm", "sh", "-ec",
  "cc -O2 -static -s -pthread -x c - -o /tmp/threads && cat /tmp/threads",
], { input: await readFile(join(root, "demos/workloads/threads.c")), maxBuffer: 4 * 1048576 });
assert.equal(counterBuild.status, 0, counterBuild.stderr?.toString());
const host =
  process.env.HOTJOIN_ADDR ??
  Object.entries(networkInterfaces())
    .sort(([a], [b]) => Number(b === "en0") - Number(a === "en0"))
    .flatMap(([, ips]) => ips)
    .find((ip) => ip.family === "IPv4" && !ip.internal)?.address;
if (!host) throw new Error("Set HOTJOIN_ADDR to a reachable non-loopback IPv4 address");
const dir = await mkdtemp(join(tmpdir(), "uk-managed-"));
const listeners = [];
const children = [];
const token = randomBytes(32).toString("hex");
const key = randomBytes(32).toString("base64");
const controller = new AbortController();
const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(480000)]);
let http, running;
try {
  await Promise.all([
    writeFile(join(dir, "token"), token, { mode: 0o600 }),
    writeFile(join(dir, "peer"), key, { mode: 0o600 }),
  ]);
  for (let i = 0; i < 3; i++) {
    const listener = createServer();
    listeners.push(listener);
    listener.listen(0, host);
    await once(listener, "listening");
  }
  console.error(
    "Managed addMember route: all local providers advertise the same interface address; pool pairLinks requires distinct endpoints on a common subnet.",
  );
  const origins = listeners.map((l) => "http://" + host + ":" + l.address().port);
  const requested = new Set();
  http = await serve(bundle, { onAsset: (path) => requested.add(path) });
  const manifest = http.origin + "/node/mf-manifest.json";
  const advertised = JSON.parse(await readFile(join(bundle, "node/mf-manifest.json"), "utf8"));
  const federation = createInstance({
    name: "managed_guest_host",
    plugins: [nodeRemotes()],
    remotes: [{ name: advertised.name, entry: manifest, type: "script" }],
  });
  const { connect } = await federation.loadRemote(advertised.name + "/machine");
  const clients = origins.map((url) => connect(url, { token }));
  async function start(i) {
    const port = listeners[i].address().port;
    await listeners[i][Symbol.asyncDispose]();
    const trusted = i === 0 ? [1, 2] : [0];
    const child = spawn(process.execPath, [
      join(root, "scripts/fabric-serve.mjs"), "serve", "--listen", host + ":" + port,
      "--origin", origins[i], "--remote", manifest, "--coordination-port", "0",
      "--max-cpus", "3", "--max-memory-mib", "256", "--max-seconds", "450", "--link-address", host, "--rdma", "off",
      "--token-file", join(dir, "token"), "--peer-key-file", join(dir, "peer"),
      ...trusted.flatMap(peer => ["--trust-peer", origins[peer]]),
      ...(i === 0 ? ["--model-path", join(dir, "weights")] : []),
    ], { stdio: ["ignore", "pipe", "pipe"] });
    const exited = once(child, "exit");
    children.push({ child, exited });
    createInterface({ input: child.stderr }).on("line", (l) => console.error(i, l));
    const ready = Promise.withResolvers();
    createInterface({ input: child.stdout }).on("line", (l) => {
      if (l.startsWith("LISTENING ")) ready.resolve();
    });
    await Promise.race([
      ready.promise,
      exited.then(([rc]) => {
        throw Error("provider exited before listen " + rc);
      }),
      once(signal, "abort").then(() => {
        throw signal.reason;
      }),
    ]);
    const ad = await clients[i].advert({ signal });
    assert.equal(ad.kernel.digest, "sha256:" + digest);
    assert.equal(ad.kernel.cpuHotplug, true);
    if (placement === "residency") assert.ok(ad.kernel.maxResidencyMembers >= 3);
    assert.ok(ad.roles.includes("secondary"));
  }
  await Promise.all([start(0), start(1)]);
  const script = [
    "set -eu",
    "old=$(cat /sys/devices/system/cpu/online)",
    'test "$old" = "0-1"',
    "boot=$(cat /proc/sys/kernel/random/boot_id)",
    "token=$(cat /proc/sys/kernel/random/uuid)",
    'echo "before $$ $boot $token $old"',
    "cat > /tmp/threads",
    "chmod 700 /tmp/threads",
    'while test "$(cat /sys/devices/system/cpu/online)" != "0-2"; do sleep 0.1; done',
    'echo "after $$ $(cat /proc/sys/kernel/random/boot_id) $token $(cat /sys/devices/system/cpu/online)"',
    "cat /sys/devices/system/node/node2/cpulist",
    "/tmp/threads all",
    placement === "residency" ? "grep residency_samples /proc/kwmove" : "grep policy_decisions /proc/kwmove",
  ].join("\n");
  const executing = Promise.withResolvers();
  let id, prior;
  running = clients[0].run("sh", ["-ec", script], {
    cpus: 3,
    peers: [{ url: origins[1], cpus: 1 }],
    reserve: [{ slot: "spare", cpus: 1 }],
    memoryMiB: 256,
    policy: { placement, ownership: "logistic", speculativeOwnership: false },
    input: counterBuild.stdout,
    signal,
    onEvent: (event) => {
      console.error("event", event.type);
      if (event.type === "accepted") id = event.id;
      if (event.type === "booted") prior = event.placement.guest;
      if (event.type === "exec") executing.resolve();
    },
  });
  await Promise.race([
    executing.promise,
    running.then(() => {
      throw Error("run exited before exec");
    }),
  ]);
  assert.equal(prior.online, "0-1");
  await start(2);
  const joined = await clients[0].addMember(id, { slot: "spare", provider: origins[2], signal });
  assert.deepEqual(joined.cpus, [2, 2]);
  assert.equal(joined.online, "0-2");
  const result = await running;
  assert.ok(requested.has("/node/mf-manifest.json"));
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(result.placement.guest.online, "0-2");
  assert.deepEqual(result.placement.hosts.map(h => h.cpus), [[0, 0], [1, 1], [2, 2]]);
  const lines = result.stdout.trim().split("\n"),
    before = lines[0].split(" "),
    after = lines[1].split(" ");
  assert.equal(before[0], "before");
  assert.equal(after[0], "after");
  assert.equal(before[4], "0-1");
  assert.equal(after[4], "0-2");
  assert.deepEqual(before.slice(1, 4), after.slice(1, 4));
  assert.match(before[2], /^[-a-f\d]{36}$/);
  assert.match(before[3], /^[-a-f\d]{36}$/);
  assert.equal(lines[2], "2");
  assert.equal(lines[3], "3 CPUs updated one heap counter to 3072");
  assert.match(lines[4], placement === "residency" ? /^residency_samples \d+/ : /^policy_decisions \d+/);
  if (placement === "residency") {
    assert.ok(result.fabric.placement.kwmove.residency_samples > 0);
    assert.equal(result.fabric.placement.kwmove.policy_decisions, 0);
  }
  const db = new DatabaseSync(join(dir, "weights"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT * FROM model").all();
    assert.equal(rows.length, 1);
    const row = rows[0],
      ranges = JSON.parse(row.identity).members;
    assert.equal(ranges[1].slot, "spare");
    const blobs = [Buffer.from(row.p), ...unpackMemberModels(Buffer.from(row.s), ranges)];
    const trained = blobs.map((b) =>
      Number(b.readBigUInt64LE(32 + 18 * b.readUInt32LE(20) + 5 * b.readUInt32LE(24))),
    );
    assert.ok(trained.every((n) => n > 0));
    console.log(
      JSON.stringify({
        digest, placement,
        before: prior.online,
        after: joined.online,
        pid: before[1],
        bootId: before[2],
        preservedShellToken: true,
        counter: lines[3],
        node2: lines[2],
        kwmove: lines[4],
        hosts: result.placement.hosts.map((h) => ({ cpus: h.cpus, link: h.link })),
        rowCount: rows.length,
        modelBytes: blobs.map((b) => b.length),
        trained,
        manifestFetched: requested.has("/node/mf-manifest.json"),
        timing: result.timing,
      }),
    );
  } finally {
    db.close();
  }
} finally {
  controller.abort();
  if (running) await running.catch(() => {});
  const stopping = children.map(async ({ child, exited }) => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  await Promise.allSettled(stopping);
  for (const listener of listeners) if (listener.listening) await listener[Symbol.asyncDispose]();
  await http?.close();
  await rm(dir, { recursive: true, force: true });
}
