// Registry entries bind a local Federation name to its manifest and trusted API origin.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createInstance } from "@module-federation/enhanced/runtime";
import { fabricDiscovery } from "../../federation/discovery.mjs";
import { isSparkPair, sparkCpus, sparkHostTrialCpus } from "./spark-cpus.mjs";
import { nodeRemotes } from "../../federation/node-remotes.mjs";

const [registryFile, ...selection] = process.argv.slice(2);
const registry = JSON.parse(await readFile(registryFile, "utf8"));
const remotes = Object.entries(registry).map(([name, { entry }]) => ({ name, entry, type: "script" }));
async function credentialFor(origin, name) {
  if (origin !== registry[name]?.origin) throw new Error("No credential configured for " + origin);
  return (await readFile(registry[name].tokenFile, "utf8")).trim();
}
const automatic = selection[0] === "--auto";
const pool = automatic && (await import("../../federation/compute-pool.mjs")).createComputePool({ credentialFor });
const catalog = new Map();
const federation = createInstance({ name: "physical_machines", remotes,
  plugins: [nodeRemotes(), pool ? pool.plugin : fabricDiscovery(remote => catalog.set(remote.name, remote))] });
await federation.preloadRemote(remotes.map(({ name }) => ({
  nameOrAlias: name, filter: () => false, share: false, depsRemote: false,
})));
const machines = new Map();
const identities = new Map();
for (const { name } of automatic ? [] : remotes) {
  if (!catalog.get(name)?.exposes.includes("compute")) throw new Error(name + " does not advertise compute");
  const compute = await federation.loadRemote(name + "/compute");
  const provider = await compute.open(origin => credentialFor(origin, name));
  const status = await provider.capabilities();
  machines.set(name, provider);
  identities.set(name, { name, host: status.host, platform: status.platform, hardwareModel: status.capabilities.hardwareModel });
  console.log(JSON.stringify({ name, host: status.host, hostCores: status.limits.hostCores,
    hostMemoryMiB: status.capabilities.memoryMiB }));
}
const cpuRequest = process.env.FABRIC_TRIAL_CPUS ? { cpus: Number(process.env.FABRIC_TRIAL_CPUS) } : {};
async function run(name, independentSpark = false) {
  const runner = pool || machines.get(name);
  if (!runner) throw new Error("Unknown machine " + name);
  const options = independentSpark ? { cpus: sparkHostTrialCpus(cpuRequest.cpus) } : cpuRequest;
  const script = process.env.FABRIC_TRIAL_SCRIPT;
  const expected = independentSpark ? "0-19" : undefined;
  const guard = expected ? `test "$(cat /sys/devices/system/cpu/online)" = ${expected} || { echo "Expected guest CPUs ${expected}" >&2; exit 1; }\n` : "";
  const result = script
    ? await runner.run("sh", ["-ec", guard + "cat /sys/devices/system/cpu/online\n" + await readFile(script, "utf8")], options)
    : await runner.run("cat", ["/sys/devices/system/cpu/online"], options);
  if (result.exitCode !== 0 || result.placement.hosts.length !== 1) throw new Error("Guest trial failed or returned an unexpected placement: " + (result.stderr ?? ""));
  const [online, ...output] = result.stdout.trim().split("\n");
  if (expected) {
    assert.equal(online, expected);
    assert.equal(result.placement.guest.online, expected);
  }
  const selected = pool ? result.placement.decision.providers.map(({ provider }) =>
    Object.keys(registry).find(name => registry[name].origin === provider)) : [name];
  console.log(JSON.stringify({ selected, online, ...(script && { output }), placement: result.placement, timing: result.timing }));
}
if (automatic) {
  if (selection.length !== 1) throw new Error("--auto selects one available provider");
  await run();
} else if (selection[0] === "--batch") {
  const { runIndependent } = await federation.loadRemote(remotes[0].name + "/machine");
  const chosen = selection.length > 1 ? selection.slice(1) : [...machines.keys()];
  const sparkPair = isSparkPair(chosen.map(name => identities.get(name)));
  if (sparkPair) sparkHostTrialCpus(cpuRequest.cpus);
  const count = 6;
  const jobs = Array.from({ length: count }, (_, i) => ({
    options: sparkPair ? { cpus: sparkCpus } : cpuRequest,
    command: "sh", args: ["-ec", (sparkPair ? 'test "$(cat /sys/devices/system/cpu/online)" = 0-19\n' : "") + 'printf %s "$1"; head -c 67108864 /dev/zero | sha256sum', "sh", i + " "],
  }));
  const start = performance.now();
  const providers = chosen.map(name => machines.get(name));
  const results = sparkPair
    ? (await Promise.all(providers.map((provider, i) => runIndependent([provider], jobs.slice(i * count / 2, (i + 1) * count / 2))))).flat()
    : await runIndependent(providers, jobs);
  const placements = results.map((result, index) => {
    if (result.status === "rejected") throw result.reason;
    const { stdout, exitCode, placement } = result.value;
    if (exitCode !== 0 || stdout.trim() !== index + " 3b6a07d0d404fab4e23b6d34bc6696a6a312dd92821332385e5af7c01c421351  -") throw new Error("Incorrect batch result " + stdout);
    if (sparkPair) assert.equal(placement.guest.online, "0-19");
    return placement.hosts[0].name;
  });
  console.log(JSON.stringify({ selected: chosen, jobs: count, wallMs: Math.round(performance.now() - start), placements }));
} else if (selection.length === 1 && selection[0] === "--each") {
  const sparkPair = isSparkPair([...identities.values()]);
  await Promise.all(remotes.map(({ name }) => run(name, sparkPair)));
} else if (selection.length) {
  if (selection.length !== 1) throw new Error("Select one provider, --auto, --each or --batch");
  await run(selection[0]);
}
