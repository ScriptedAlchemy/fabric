// Registry entries bind a local Federation name to its manifest and trusted API origin.
import { readFile } from "node:fs/promises";
import { createInstance } from "@module-federation/enhanced/runtime";
import { fabricDiscovery } from "../../federation/discovery.mjs";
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
for (const { name } of automatic ? [] : remotes) {
  if (!catalog.get(name)?.exposes.includes("compute")) throw new Error(name + " does not advertise compute");
  const compute = await federation.loadRemote(name + "/compute");
  const provider = await compute.open(origin => credentialFor(origin, name));
  const status = await provider.capabilities();
  machines.set(name, provider);
  console.log(JSON.stringify({ name, host: status.host, hostCores: status.limits.hostCores,
    hostMemoryMiB: status.capabilities.memoryMiB, pager: status.capabilities.coherentPaging ?? status.capabilities.userfaultfd, rdma: status.capabilities.rdma }));
}
const cpuRequest = process.env.FABRIC_TRIAL_CPUS ? { cpus: Number(process.env.FABRIC_TRIAL_CPUS) } : {};
async function run(names, hosts = names.length) {
  const clients = names.map(name => {
    if (!machines.has(name)) throw new Error("Unknown machine " + name);
    return machines.get(name);
  });
  const [primary, ...peers] = clients;
  if (peers.length && typeof primary.advert !== "function") throw new Error("Rebuild the primary remote with explicit peer selection support");
  const requested = { ...cpuRequest };
  if (process.env.FABRIC_TRIAL_LATENCY_AWARE === "1") requested.policy = { ownership: "logistic", latencyAware: true };
  if (process.env.FABRIC_TRIAL_OBSERVE_ONLY === "1") requested.policy = { ownership: "logistic", speculativeOwnership: false };
  if (process.env.FABRIC_TRIAL_PLACEMENT) requested.policy = { ...requested.policy, placement: process.env.FABRIC_TRIAL_PLACEMENT };
  if (process.env.FABRIC_TRIAL_PHASES === "1") requested.policy = { ...requested.policy, measurePhases: true };
  const options = { ...requested, hosts, ...(peers.length && { peers }) };
  const script = process.env.FABRIC_TRIAL_SCRIPT;
  const runner = pool || primary;
  const result = script
    ? await runner.run("sh", ["-ec", "cat /sys/devices/system/cpu/online\n" + await readFile(script, "utf8")], options)
    : await runner.run("cat", ["/sys/devices/system/cpu/online"], options);
  if (result.exitCode !== 0 || (hosts !== "auto" && result.placement.hosts.length !== hosts)) throw new Error("Guest trial failed or returned an unexpected placement: " + (result.stderr ?? ""));
  const [online, ...output] = result.stdout.trim().split("\n");
  const selected = pool ? result.placement.decision.providers.map(({ provider }) =>
    Object.keys(registry).find(name => registry[name].origin === provider)) : names;
  console.log(JSON.stringify({ selected, online, ...(script && { output }), placement: result.placement, timing: result.timing, fabric: result.fabric }));
}
if (automatic) {
  await run([], selection[1] === undefined ? "auto" : Number(selection[1]));
} else if (selection[0] === "--batch") {
  const { runIndependent } = await federation.loadRemote(remotes[0].name + "/machine");
  const count = 6;
  const jobs = Array.from({ length: count }, (_, i) => ({
    options: cpuRequest,
    command: "sh", args: ["-ec", 'printf %s "$1"; head -c 67108864 /dev/zero | sha256sum', "sh", i + " "],
  }));
  const chosen = selection.length > 1 ? selection.slice(1) : [...machines.keys()];
  const start = performance.now();
  const results = await runIndependent(chosen.map(name => machines.get(name)), jobs);
  const placements = results.map((result, index) => {
    if (result.status === "rejected") throw result.reason;
    const { stdout, exitCode, placement } = result.value;
    if (exitCode !== 0 || stdout.trim() !== index + " 3b6a07d0d404fab4e23b6d34bc6696a6a312dd92821332385e5af7c01c421351  -") throw new Error("Incorrect batch result " + stdout);
    return placement.hosts[0].name;
  });
  console.log(JSON.stringify({ selected: chosen, jobs: count, wallMs: Math.round(performance.now() - start), placements }));
} else if (selection.length === 1 && selection[0] === "--each") {
  await Promise.all(remotes.map(({ name }) => run([name])));
} else if (selection.length) {
  await run(selection);
}
