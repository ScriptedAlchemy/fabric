// node demos/fabric/late-join.mjs <registry.json> <static AArch64 threads ELF> <initial> <initial> <late>
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createInstance } from "@module-federation/enhanced/runtime";
import { createComputePool } from "../../federation/compute-pool.mjs";
import { checkSparkRanges, isSparkPair, pairCpus, sparkCpus } from "./spark-cpus.mjs";
import { pairLinks } from "../../federation/fabric/pair-links.mjs";
import { nodeRemotes } from "../../federation/node-remotes.mjs";

export async function planLateJoin(initialAdverts, pool, lateAdvert) {
  const sparkPair = isSparkPair(initialAdverts);
  const initialCpus = sparkPair ? pairCpus : 2;
  const present = initialCpus + 1;
  const options = { cpus: present, hosts: 2, memoryMiB: sparkPair ? 2048 : 256,
    reserve: [{ slot: "expansion", cpus: 1 }], policy: { compression: "lz4" } };
  if (sparkPair) {
    const plan = await pool.plan(options).catch(cause => {
      throw new Error("The initial Sparks need 20 available CPUs each and a shared 41-CPU hot-add kernel with 2048 MiB guest RAM", { cause });
    });
    assert.deepEqual(plan.map(p => p.cpus), [sparkCpus, sparkCpus], "The initial Sparks must each grant 20 CPUs before the reserved CPU joins");
    const [primary] = plan;
    const third = await lateAdvert();
    assert.ok(third.freeCores >= 1 && third.maxGuestMemoryMiB >= options.memoryMiB && third.roles?.includes("secondary") &&
      third.kernel?.cpuHotplug && third.kernel.digest === primary.advert.kernel.digest && third.lz4 === true &&
      third.trustedPeers?.includes(primary.origin) && primary.advert.trustedPeers?.includes(third.origin) &&
      pairLinks(primary.advert.links, third.links ?? []),
      "The late provider must accept the reserved CPU with the same hot-add kernel, RAM, LZ4, mutual trust and a shared link");
  }
  return { sparkPair, initialCpus, options };
}

async function main() {
  const [registryFile, executable, first, second, late] = process.argv.slice(2);
  const registry = JSON.parse(await readFile(registryFile, "utf8")), input = await readFile(executable);
  const names = [first, second, late];
  assert.equal(new Set(names).size, 3);
  const remote = name => ({ name, entry: registry[name].entry, type: "script" });
  const owner = origin => names.find(name => registry[name].origin === origin);
  async function credentialFor(origin, name) {
    assert.equal(origin, registry[name].origin);
    return (await readFile(registry[name].tokenFile, "utf8")).trim();
  }
  async function advert(name) {
    const origin = registry[name].origin;
    const response = await fetch(origin + "/v1/advert", { headers: { authorization: "Bearer " + await credentialFor(origin, name) } });
    assert.ok(response.ok, `Cannot read ${name} advert: HTTP ${response.status}`);
    return { ...await response.json(), name, origin };
  }
  async function activity() {
    return Object.fromEntries(await Promise.all(names.map(async name => [name, (await advert(name)).active])));
  }

  const pool = createComputePool({ credentialFor });
  const runtime = createInstance({ name: "physical_hotplug", remotes: [remote(first), remote(second)], plugins: [nodeRemotes(), pool.plugin] });
  const { sparkPair, initialCpus, options } = await planLateJoin(await Promise.all([first, second].map(advert)), pool, () => advert(late));
  const present = options.cpus, bootOnline = `0-${initialCpus - 1}`, finalOnline = `0-${initialCpus}`;
  const ranges = [[0, initialCpus / 2 - 1], [initialCpus / 2, initialCpus - 1], [initialCpus, initialCpus]];
  const script = [
    "set -eu", "boot=$(cat /proc/sys/kernel/random/boot_id)", "token=$(cat /proc/sys/kernel/random/uuid)",
    'echo "before $$ $boot $token $(cat /sys/devices/system/cpu/online) $(cat /sys/devices/system/node/online)"',
    "cat > /tmp/threads", "chmod 700 /tmp/threads",
    `while [ "$(cat /sys/devices/system/cpu/online)" != "${finalOnline}" ]; do sleep 0.1; done`,
    'echo "after $$ $(cat /proc/sys/kernel/random/boot_id) $token $(cat /sys/devices/system/cpu/online) $(cat /sys/devices/system/node/online)"',
    "/tmp/threads all",
  ].join("\n");

  const events = [], executing = Promise.withResolvers(), joining = Promise.withResolvers(), controller = new AbortController();
  const started = performance.now();
  let boot, result;
  const running = pool.run("sh", ["-ec", script], { ...options, input, signal: controller.signal,
    onEvent(event) {
      console.error("EVENT", event.type);
      events.push({ type: event.type, elapsedMs: Math.round(performance.now() - started) });
      if (event.type === "booted") boot = event.placement;
      if (event.type === "exec") executing.resolve();
      if (event.type === "member-online") joining.resolve(event);
      if (event.type === "member-error") controller.abort(event.error);
    } });
  async function whileRunning(signal) {
    return await Promise.race([signal, running.then(value => {
      throw new Error("Guest exited before the requested event: " + value.exitCode + " " + value.stderr);
    })]);
  }
  try {
    await whileRunning(executing.promise);
    assert.equal(boot.guest.online, bootOnline);
    assert.equal(boot.guest.present, finalOnline);
    assert.equal(boot.hosts.length, 2);
    if (sparkPair) checkSparkRanges(boot.hosts[0].cpus, boot.hosts[1].cpus);
    else assert.deepEqual(boot.hosts.map(h => h.cpus), ranges.slice(0, 2));
    const initial = await activity();
    assert.deepEqual(initial, { [first]: 1, [second]: 1, [late]: 0 });
    events.push({ type: "registerRemote", elapsedMs: Math.round(performance.now() - started) });
    runtime.registerRemotes([remote(late)]);
    const joined = await whileRunning(joining.promise);
    assert.equal(joined.provider, registry[late].origin);
    assert.deepEqual(joined.member.cpus, ranges[2]);
    assert.equal(joined.member.online, finalOnline);
    result = await running;
    assert.equal(result.exitCode, 0, result.stderr);
    const [beforeLine, afterLine, counter] = result.stdout.trim().split("\n");
    const before = beforeLine.split(" "), after = afterLine.split(" ");
    assert.deepEqual([before[0], ...before.slice(4)], ["before", bootOnline, "0"]);
    assert.deepEqual([after[0], ...after.slice(4)], ["after", finalOnline, "0"]);
    assert.deepEqual(before.slice(1, 4), after.slice(1, 4));
    assert.match(before[1], /^\d+$/);
    assert.match(before[2], /^[\da-f-]{36}$/);
    assert.match(before[3], /^[\da-f-]{36}$/);
    assert.equal(counter, `${present} CPUs updated one heap counter to ${1024 * present}`);
    assert.equal(result.placement.guest.online, finalOnline);
    const origins = result.placement.decision.providers.map(p => p.provider);
    assert.deepEqual(new Set(origins), new Set(names.map(name => registry[name].origin)));
    const stats = [result.fabric.stats.primary, ...result.fabric.stats.secondary.members.map(p => p.stats)];
    assert.deepEqual(result.placement.hosts.map(h => h.cpus), ranges);
    const members = result.placement.hosts.map(({ role, cpus, link, paging }, i) => {
      const { sent, received, compressedSent, compressedReceived, wireBytesSent, wireBytesReceived, compressionNegotiated } = stats[i];
      assert.ok(sent > 0 && received > 0);
      const traffic = result.fabric.receipts.receipts[i].map(({ channel, sent, received, exitCode }) => {
        assert.ok(exitCode === undefined || exitCode === 0);
        return { channel, sent, received, exitCode };
      });
      return { member: owner(origins[i]), role, cpus, link, paging, traffic,
        pager: { sent, received, compressedSent, compressedReceived, wireBytesSent, wireBytesReceived, compressionNegotiated } };
    });
    const released = await activity();
    assert.deepEqual(released, Object.fromEntries(names.map(name => [name, 0])));
    console.log(JSON.stringify({ verified: true, inputSha256: createHash("sha256").update(input).digest("hex"),
      scriptSha256: createHash("sha256").update(script).digest("hex"), events, initial, released, members, timing: result.timing,
      guest: { initialCPUs: boot.guest.online, finalCPUs: result.placement.guest.online, memoryMiB: result.placement.memoryMiB, initialNodes: before[5],
        finalNodes: after[5], pidPreserved: true, bootIdPreserved: true, shellTokenPreserved: true, sharedAtomicResult: 1024 * present } }));
  } finally {
    controller.abort();
    await running.catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
