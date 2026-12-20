import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { parseReceipt } from "@fabric/contract";
import { membershipWire } from "@fabric/contract/membership";
import { browseProviders } from "@fabric/client/discovery-announcement";
import { membershipClient } from "@fabric/client/discovery-enrollment";
import { PeerJobClient } from "@fabric/client/peer-jobs";
import { ProviderRegistry } from "@fabric/client/discovery-registry";
import { providerIdentity } from "@fabric/provider/provider-identity";
import { mainModule as cli } from "../../packages/cli/src/build-dir.ts";
import { executeCli, recordFd, settledJob } from "../../packages/cli/src/sdk-process.ts";
import { localControl } from "../../packages/cli/src/enrollment.ts";

const run = promisify(execFile);
const root = await mkdtemp("/tmp/fabric-journey-");
const children = new Map();
const home = name => join(root, name);
const env = name => ({ ...process.env, FABRIC_HOME: home(name) });

async function call(name, ...args) {
  return (await run(process.execPath, [cli, ...args], { env: env(name), timeout: 15_000 })).stdout;
}

async function start(name, ...args) {
  const { listen, workspace } = { listen: "127.0.0.1:0", workspace: join(root, "workspace") };
  const child = spawn(process.execPath, [cli, ...args, "--name", name, "--listen", listen,
    "--workspace", `${name === "alpha" ? "alpha" : "shared"}=${workspace}`], {
    env: env(name), stdio: ["ignore", "pipe", "inherit"],
  });
  const done = once(child, "exit");
  children.set(name, { child, done });
  const lines = createInterface({ input: child.stdout });
  try {
    const line = await Promise.race([
      once(lines, "line", { signal: AbortSignal.timeout(15_000) }).then(([line]) => line),
      done.then(([status, signal]) => { throw new Error(`${name} exited during startup (${status ?? signal})`); }),
    ]);
    const [, id, url] = / (SHA256:[a-f0-9]{64}) at (https:\/\/\S+)$/.exec(line) ?? [];
    assert.ok(id && url, line);
    return { id, url };
  } finally {
    lines.close();
  }
}

async function stop(name) {
  const { child, done } = children.get(name);
  child.kill("SIGTERM");
  const [status, signal] = await done;
  children.delete(name);
  assert.equal(signal, null);
  assert.equal(status, 0);
}

async function local(name) {
  return localControl(home(name), "GET", "/", membershipWire.local);
}

async function checkList(name, expected) {
  const { machines } = JSON.parse(await call(name, "status", "--json"));
  assert.deepEqual(machines.map(({ name, state }) => [name, state]).sort(), expected.map(name => [name, "ready"]).sort());
}

/** Submit one job on a peer session holding `key`: status 200 with its outcome, or the refusal's status. */
async function submitJob(target, key, grant, job) {
  const jobs = new PeerJobClient({ key });
  try {
    const result = await jobs.submit(target, { kind: job.isolation === "process" ? "workspace" : "guest", id: randomUUID(), grant, job,
      mountGrants: [] }, { signal: AbortSignal.timeout(20_000), onEvent() {} });
    if ("refused" in result) return { status: result.refused.status, text: result.refused.message };
    if ("outcome" in result) return { status: 200, outcome: result.outcome, text: JSON.stringify(result.outcome) };
    return { status: 0, text: JSON.stringify(result) };
  } finally {
    jobs.close();
  }
}

const guest = (target, key, grant) => submitJob(target, key, grant, { isolation: "guest", where: { kind: "provider", id: target.id },
  command: "printf", args: ["fabric-guest"], cpus: 1, memoryMiB: 256 });

const workspaceJob = (target, grant, key) => submitJob(target, key, grant, { isolation: "process", command: "/bin/pwd", args: [],
  where: { kind: "workspace", cwd: "/workspace/shared" } });

async function localReceipts(id) {
  const receipts = [];
  for (const preset of ["local", "portable", "portable", "local"]) {
    const result = settledJob(await executeCli(["run", "--preset", preset, "--no-project", "--record-fd", String(recordFd),
      "--", "printf", "fabric-local"], home("alpha"), { signal: AbortSignal.timeout(60_000) }));
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.equal(result.stdout.toString(), "fabric-local");
    const inspected = await run(process.execPath, [cli, "inspect", result.id, "--json"], { env: env("alpha") });
    const parsed = parseReceipt(JSON.parse(inspected.stdout).receipt);
    assert.ok(parsed.ok);
    assert.equal(parsed.value.provider.id, id);
    receipts.push(parsed.value);
  }
  assert.equal(new Set(receipts.map(receipt => receipt.job)).size, 4);
  assert.deepEqual(receipts.map(receipt => receipt.backend.kind), ["native-vm", "wasm", "wasm", "native-vm"]);
  console.log("receipts: 4 distinct jobs, one provider TLS identity, native-vm and wasm");
}

try {
  await mkdir(join(root, "workspace"));
  const alpha = await start("alpha", "up", "--fabric-name", "loopback");
  async function invite(name, workspace = false) {
    const file = join(root, `${name}.invite`);
    await call("alpha", "invite", "--out", file, ...(workspace ? ["--workspace-commands"] : []));
    return file;
  }
  const beta = await start("beta", "join", "--invite-file", await invite("beta"));
  await checkList("beta", ["alpha", "beta"]);
  const announced = await browseProviders("127.0.0.1");
  assert.ok(announced.some(candidate => candidate.id === alpha.id && candidate.url === alpha.url));
  assert.ok(announced.some(candidate => candidate.id === beta.id && candidate.url === beta.url));
  console.log("up/join/status: two ready providers from one one-use invite; loopback announcement found both");

  const { enrollment } = await local("alpha");
  const registry = new ProviderRegistry({ client: membershipClient(enrollment, async seed =>
    (await browseProviders("127.0.0.1")).find(candidate => candidate.id === seed.id) ?? seed) });
  await registry.refresh();
  assert.equal(registry.owners().get("shared")?.owner, beta.id);
  await stop("beta");
  await registry.refresh();
  assert.equal(registry.owners().get("shared")?.error.kind, "owner-unavailable");
  const gamma = await start("gamma", "join", "--invite-file", await invite("gamma", true));
  await registry.refresh();
  assert.equal(registry.owners().get("shared")?.error.kind, "ambiguous-owner");
  console.log("late join: retained the stopped owner and rejected its conflicting claim");

  const restarted = await start("beta", "join");
  assert.equal(restarted.id, beta.id);
  assert.equal(restarted.url, beta.url);
  await checkList("alpha", ["alpha", "beta", "gamma"]);
  const betaBefore = membershipWire.enrollment(await readFile(join(home("beta"), "membership.json")));
  const betaClient = membershipClient(betaBefore, async seed => seed);
  const oldGrant = await betaClient.grant(gamma.id, "guest-jobs");
  const betaKey = await providerIdentity(home("beta"));
  const guestJob = await guest(gamma, betaKey, oldGrant);
  assert.equal(guestJob.status, 200, guestJob.text);
  assert.equal(guestJob.outcome.stdout, "fabric-guest");
  const guestBackend = guestJob.outcome.receipt.backend.kind;
  assert.ok(["native-vm", "wasm"].includes(guestBackend), guestJob.text);

  await stop("beta");
  const rotated = await start("beta", "join", "--invite-file", await invite("beta-rotation"));
  assert.equal(rotated.id, beta.id);
  assert.equal((await guest(gamma, betaKey, oldGrant)).status, 401);
  const betaAfter = membershipWire.enrollment(await readFile(join(home("beta"), "membership.json")));
  assert.ok(betaBefore.access.credential !== betaAfter.access.credential, "re-enrollment issues a new credential");
  await call("alpha", "revoke", beta.id);
  await assert.rejects(membershipClient(betaAfter, async seed => seed).grant(gamma.id, "guest-jobs"), { status: 401 });
  await checkList("gamma", ["alpha", "gamma"]);
  console.log(`compute: real ${guestBackend} guest ran on the late member; rotation and revocation preserved other members`);

  const alphaKey = await providerIdentity(home("alpha"));
  const alphaClient = membershipClient(enrollment, async seed => seed);
  const workspaceGrant = await alphaClient.grant(gamma.id, "workspace-commands");
  assert.equal((await workspaceJob(gamma, workspaceGrant, alphaKey)).status, 403);
  await call("gamma", "approve", alpha.id, "--workspace-commands");
  const native = await workspaceJob(gamma, workspaceGrant, alphaKey);
  assert.equal(native.status, 200, native.text);
  assert.deepEqual([native.outcome.status, native.outcome.exitCode], ["done", 0]);
  await stop("gamma");
  const gammaAgain = await start("gamma", "join");
  assert.equal(gammaAgain.id, gamma.id);
  assert.equal((await workspaceJob(gammaAgain, workspaceGrant, alphaKey)).status, 200);
  await call("gamma", "revoke", alpha.id, "--workspace-commands");
  assert.equal((await workspaceJob(gammaAgain, workspaceGrant, alphaKey)).status, 403);
  console.log("workspace: destination approved the seed locally, retained the approval across restart and revoked it");

  await stop("alpha");
  const alphaAgain = await start("alpha", "up");
  assert.equal(alphaAgain.id, alpha.id);
  assert.equal(alphaAgain.url, alpha.url);
  await checkList("gamma", ["alpha", "gamma"]);
  console.log("restart: seed and member recovered at their saved ports with unchanged TLS identities");
  await localReceipts(alpha.id);
} finally {
  try {
    await Promise.all([...children.keys()].map(stop));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
