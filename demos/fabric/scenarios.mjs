// General workloads for a guest that spans two members, each wide enough to
// want more CPUs than one member has. Every scenario runs after a fresh boot
// of a pair (see local-pair.mjs) twice: held to the primary's CPUs ("one")
// and free over both ("two"). Both arms still boot the two-member guest and must
// produce the same output, compared by digest, and the report gives the time
// of each. Extra arms and repetitions are selected below.
//   cpu       one CPU-bound process per guest CPU, each with its own memory
//   compress  one process per guest CPU compressing its own generated text file in tmpfs
//   shells    one worker per guest CPU, each running hundreds of short commands
//   builds    several cargo builds at once, each its own tree of compiler processes
//   vitest    the t3code web unit-test project, with one fork per guest CPU
// BUILD_DISK and VITEST_DISK supply their respective prepared images.
//   node demos/fabric/scenarios.mjs <kernel> <static AArch64 pin> [manifest]
// SCENARIOS picks a subset ("cpu,builds"); ROUNDS repeats each arm (default 1).
// WARM=1 warms each builds arm before timing it, then clears the build outputs
// so the rerun measures compilation with a warmed file cache.
// ARMS (default "one two") may name "split" for builds: the guest is free, but each
// build is held to one member, alternating, which is what placing whole jobs would do;
// "jobs": free, each build a session of its own, which the kernel places; and "roots":
// as split, but each member's builds run from their own copy of the disk (BUILD_DISK_B,
// /dev/wdb), so the two members share no file, directory or file cache.
import { readFile } from "node:fs/promises";
import { inBuildRoot, setup as mountBuildDisk, setupAt } from "./cargo-guest.mjs";
import { inGuestRoot, mountGuestDisk } from "./disk-guest.mjs";
import { pathToFileURL } from "node:url";

const vitestEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", LANG: "C.UTF-8", CI: "1" };

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer`);
  return value;
}

/** Validate the whole comparison before booting any guests. */
export function scenarioOptions(env = process.env) {
  const rounds = positiveInteger(Number(env.ROUNDS ?? 1), "ROUNDS");
  const builds = positiveInteger(Number(env.BUILDS ?? 10), "BUILDS");
  const scenarios = createScenarios(builds);
  const wanted = env.SCENARIOS?.split(",").map(name => name.trim()) ??
    Object.keys(scenarios).filter(name => name !== "roots" && (!scenarios[name].diskEnv || env[scenarios[name].diskEnv]));
  const armNames = (env.ARMS ?? "one two").trim().split(/\s+/);
  for (const name of wanted) {
    if (!Object.hasOwn(scenarios, name) || name === "roots") throw new TypeError(`Unknown scenario "${name}"; roots is an arm of builds`);
    for (const arm of armNames) {
      if (!["one", "two", ...(name === "builds" ? ["split", "jobs", "roots"] : [])].includes(arm)) {
        throw new TypeError(`Unknown arm "${arm}" for ${name}`);
      }
      const scenario = name === "builds" && arm === "roots" ? scenarios.roots : scenarios[name];
      for (const key of [scenario.diskEnv, scenario.secondDiskEnv].filter(Boolean)) {
        if (!env[key]) throw new TypeError(`${name} ${arm} needs ${key}`);
      }
    }
  }
  if (new Set(wanted).size !== wanted.length || new Set(armNames).size !== armNames.length) {
    throw new TypeError("SCENARIOS and ARMS must not contain duplicates; use ROUNDS to repeat runs");
  }
  return { rounds, builds, wanted, armNames, warm: env.WARM === "1" };
}

const waitForWorkers = `failed=0
for pid in $pids; do wait "$pid" || failed=1; done
[ "$failed" -eq 0 ] || { echo "a workload worker failed" >&2; exit 1; }`;

// Emit one checked, ordered hash record per library. Shared and separate roots
// use the same collector, including the requirement that every build produced a library.
function buildWork(builds, first = 1, step = 1, pinned = false) {
  return `cd /work/rspack
pids=""
for b in $(seq ${first} ${step} ${builds}); do
  (${pinned ? 'p=$PIN_A; [ $((b % 2)) != 0 ] || p=$PIN_B; ' : ""}CARGO_TARGET_DIR=/work/tgt/$b ${pinned ? "$p " : ""}cargo build --locked --offline -p css-module-lexer >/work/tgt/log$b 2>&1 || { echo "build $b failed:" >&2; tail -5 /work/tgt/log$b >&2; exit 1; }) &
  pids="$pids $!"
done
${waitForWorkers}
for b in $(seq ${first} ${step} ${builds}); do
  n=0
  for f in /work/tgt/$b/debug/*.rlib /work/tgt/$b/debug/*/*.rlib /work/tgt/$b/debug/*/*/*.rlib /work/tgt/$b/debug/*/*/*/*.rlib /work/tgt/$b/debug/*/*/*/*/*.rlib; do
    [ -f "$f" ] || continue
    hash=$(sha256sum "$f") || exit 1
    n=$((n + 1))
    echo "$b $n \${hash%% *}"
  done
  [ "$n" -gt 0 ] || { echo "build $b produced no .rlib" >&2; exit 1; }
done`;
}

// Each script takes the worker count as $1 and ends by printing the sha256 of what it produced.
export function createScenarios(builds = 10) {
  positiveInteger(builds, "BUILDS");
  return {
  cpu: { script: `rm -f /tmp/out*
pids=""
for j in $(seq $1); do
  awk -v j=$j 'BEGIN { for (i = 0; i < 20000; i++) a[i] = i * j; for (r = 0; r < 8; r++) for (i = 0; i < 20000; i++) s += a[i] % 7; print j, s }' > /tmp/out$j &
  pids="$pids $!"
done
${waitForWorkers}
[ "$(cat /tmp/out* | wc -l)" -eq $1 ] || { echo "only $(cat /tmp/out* | wc -l) of $1 jobs finished" >&2; exit 1; }
cat /tmp/out* | sort -n | sha256sum | cut -d" " -f1` },
  // The inputs and reference hashes are made before the clock starts.
  compress: { prepare: String.raw`mkdir -p /tmp/in /tmp/gz
for j in $(seq $1); do
  [ -s /tmp/in/$j ] || awk -v j=$j 'BEGIN { srand(j); for (i = 0; i < 220000; i++) printf "%d %s line %d of worker %d\n", int(rand() * 1e9), "payload", i, j }' > /tmp/in/$j
  sha256sum /tmp/in/$j > /tmp/in/hash$j
done`,
    script: `rm -f /tmp/gz/*
pids=""
for j in $(seq $1); do gzip -c /tmp/in/$j > /tmp/gz/$j.gz & pids="$pids $!"; done
${waitForWorkers}
for j in $(seq $1); do
  expected=$(cat /tmp/in/hash$j)
  (gunzip -c /tmp/gz/$j.gz || { echo failed > /tmp/gz/failed; exit 1; }) | sha256sum > /tmp/gz/digest$j
  [ ! -e /tmp/gz/failed ] || { echo "decompression failed for worker $j" >&2; exit 1; }
  actual=$(cat /tmp/gz/digest$j)
  [ "\${actual%% *}" = "\${expected%% *}" ] || { echo "compression changed worker $j input" >&2; exit 1; }
done
for j in $(seq $1); do cat /tmp/gz/digest$j; done | sha256sum | cut -d" " -f1` },
  shells: { script: `rm -rf /tmp/sh; mkdir /tmp/sh
pids=""
for j in $(seq $1); do
  (i=0; while [ $i -lt 150 ]; do i=$((i + 1)); echo "$j $i $(echo "$j.$i" | sha256sum | cut -c1-8)" | sed "s/^/w/" | grep -c w >/dev/null; echo "$j $i" >> /tmp/sh/$j; done) &
  pids="$pids $!"
done
${waitForWorkers}
[ "$(cat /tmp/sh/* | wc -l)" -eq $(($1 * 150)) ] || { echo "$(cat /tmp/sh/* | wc -l) of $(($1 * 150)) steps finished" >&2; exit 1; }
cat /tmp/sh/* | sort | sha256sum | cut -d" " -f1` },
  // Runs inside the build disk's root, which has no find or ls. Each build has its own target directory.
  builds: { diskEnv: "BUILD_DISK", mount: `set -- tmpfs\n${mountBuildDisk}`, inRoot: inBuildRoot,
    script: `(set -e\n${buildWork(builds, 1, 1, true)}) > /work/tgt/hashes
cut -d" " -f3 /work/tgt/hashes | sha256sum | cut -d" " -f1` },
  // The builds scenario with a root per member. Each half prints "build index hash" for its libraries
  // and the halves are put back in build order, so the digest is the one the other arms print.
  roots: { diskEnv: "BUILD_DISK", secondDiskEnv: "BUILD_DISK_B", mount: `set -- tmpfs\n${mountBuildDisk}\n${setupAt("/dev/wdb", "/buildroot2")}`,
    command: masks => `pids=""\n` + [["/buildroot", masks.primary, 1], ["/buildroot2", masks.secondary, 2]].map(([root, mask, first], half) =>
      `${inBuildRoot(buildWork(builds, first, 2), `/pin/pin ${mask} `, root)} > /tmp/half${half} &
pids="$pids $!"`).join("\n") +
      `\n${waitForWorkers}
cat /tmp/half0 /tmp/half1 | sort -n -k1,1 -k2,2 | cut -d" " -f3 | sha256sum | cut -d" " -f1` },
  vitest: {
    diskEnv: "VITEST_DISK",
    mount: `${mountGuestDisk({ readOnly: true })}\nmount -t tmpfs tmpfs /buildroot/tmp`,
    inRoot: (script, prefix) => inGuestRoot(script, vitestEnv, prefix),
    script: `exec /bin/bash /opt/vitest/run.sh "$1"`,
    readResult: async sh => JSON.parse(await sh("cat /buildroot/tmp/vitest-observed.json")),
  },
  };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const { withPair } = await import("./local-pair.mjs");
  if (env.FABRIC_PAIR_LEAF) return withPair({ self: import.meta.url }, () => {});
  const [kernelPath, pinPath, manifest] = argv;
  if (!kernelPath || !pinPath) throw new TypeError("Usage: node demos/fabric/scenarios.mjs <kernel> <static AArch64 pin> [manifest]");
  const { rounds, builds, wanted, armNames, warm } = scenarioOptions(env);
  const scenarios = createScenarios(builds);

  // Between the warm-up and the timed run of builds: empty every target directory, from outside the roots.
  const resetBuilds = `for root in /buildroot /buildroot2; do [ ! -d $root/work/tgt ] || rm -rf $root/work/tgt/* ; done; rm -f /tmp/half[01]`;
  const results = [];
  let header;
  for (const name of wanted) {
    const arms = [];
    for (let round = 0; round < rounds; round++) for (const arm of round % 2 ? armNames.toReversed() : armNames) {
      // The roots arm of builds is the same work laid out differently, so it is measured as builds.
      const scenario = name === "builds" && arm === "roots" ? scenarios.roots : scenarios[name];
      const disk = [scenario.diskEnv, scenario.secondDiskEnv].filter(Boolean).map(key => env[key]);
      arms.push(await withPair({ self: import.meta.url, kernelPath, manifest, ...(disk.length && { disk }) }, async ({ sh, measure, report, masks, cpus, log }) => {
        await sh("cat > /tmp/pin && chmod +x /tmp/pin", new Uint8Array(await readFile(pinPath)));
        if (scenario.mount) await sh(scenario.mount);
        if (scenario.prepare) await sh(`set -- ${cpus}\n${scenario.prepare}`);
        header = report();
        let command;
        if (scenario.command) command = scenario.command(masks);
        else if (scenario.inRoot) command = scenario.inRoot(`set -- ${cpus}\n${arm === "split" ? `PIN_A="/pin/pin ${masks.primary}" PIN_B="/pin/pin ${masks.secondary}"\n` : arm === "jobs" ? `PIN_A="/pin/pin job" PIN_B="/pin/pin job"\n` : 'PIN_A="" PIN_B=""\n'}${scenario.script}`, arm === "one" ? `/pin/pin ${masks.primary} ` : "");
        else {
          await sh("cat > /tmp/scenario.sh", scenario.script);
          command = `${arm === "one" ? `/tmp/pin ${masks.primary} ` : ""}sh -e /tmp/scenario.sh ${cpus}`;
        }
        let warmDigest;
        if (warm && name === "builds") {
          warmDigest = (await sh(command)).split("\n").at(-1);
          await sh(resetBuilds);
        }
        const { phase, work, ...measured } = await measure(arm, command, { work: name });
        if (warmDigest !== undefined && warmDigest !== measured.digest) {
          throw new Error(`${name} ${arm}: warm-up and timed builds produced different output`);
        }
        const result = { arm, ...(warmDigest !== undefined && { warm: true }), ...measured, ...await scenario.readResult?.(sh) };
        log(JSON.stringify({ scenario: name, ...result }));
        return result;
      }));
    }
    if (new Set(arms.map(a => a.digest)).size !== 1) throw new Error(`${name}: the arms produced different output`);
    // Every run is in `arms`; `medianSeconds` names each arm (the mean of the two middle runs for an even count).
    const medianSeconds = Object.fromEntries(armNames.map(arm => {
      const s = arms.filter(a => a.arm === arm).map(a => a.seconds).sort((a, b) => a - b), mid = s.length >> 1;
      return [arm, Math.round((s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2) * 100) / 100];
    }));
    results.push({ scenario: name, medianSeconds, arms });
    process.stderr.write(`SCENARIO ${name}: ${armNames.map(arm => `${arm} ${medianSeconds[arm]}s`).join(", ")}\n`);
  }
  console.log(JSON.stringify({ ...header, rounds, results }, null, 2));

}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
