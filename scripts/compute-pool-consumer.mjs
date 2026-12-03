import { createInstance } from "@module-federation/enhanced/runtime";
import { createComputePool } from "../federation/compute-pool.mjs";

export async function exerciseComputePool(remotes, type, plugins = []) {
  const pool = createComputePool({ credentialFor(origin, name) {
    const remote = remotes.find(item => item.name === name && item.origin === origin);
    if (!remote) throw new Error(`Unexpected provider ${name} at ${origin}`);
    return remote.token;
  } });
  const runtime = createInstance({ name: "pool_smoke_" + type, plugins: [...plugins, pool.plugin] });
  const [small, large] = remotes;
  const register = remote => runtime.registerRemotes([{ name: remote.name, entry: remote.entry, type }]);
  const options = cpus => ({ cpus, memoryMiB: 128, hosts: "auto" });
  const plan = async cpus => (await pool.plan(options(cpus))).map(({ name, origin, cpus }) => ({ name, origin, cpus }));
  const run = async cpus => {
    const result = await pool.run("cat", ["/sys/devices/system/cpu/online"], options(cpus));
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr,
      providers: result.placement.decision.providers.map(({ provider, cpus }) => ({ origin: provider, cpus })) };
  };

  register(small);
  await runtime.preloadRemote([{ nameOrAlias: small.name, filter: () => false, share: false, depsRemote: false }]);
  const first = { plan: await plan(1), guest: await run(1) };

  register(large);
  await runtime.loadRemote(large.name + "/ownershipModel");
  const second = { plan: await plan(2), guest: await run(2) };
  const failed = await pool.run("sh", ["-c", "exit 23"], options(1));
  const failedJob = { exitCode: failed.exitCode, origin: new URL(failed.provider.url).origin };
  const removed = pool.remove(large.name);
  const afterRemoval = await plan(1);
  let missing;
  try { await plan(2); }
  catch (error) { missing = error.capability; }
  const rejoined = pool.add(large.name);
  const afterRejoin = await plan(2);
  return { first, second, failedJob, removed, afterRemoval, missing, rejoined, afterRejoin };
}

if (typeof window !== "undefined") window.exerciseComputePool = exerciseComputePool;
