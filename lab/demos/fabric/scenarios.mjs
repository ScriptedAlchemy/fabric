// General workloads for a guest that spans two members, each wide enough to
// want more CPUs than one member has. Every scenario runs after a fresh boot
// of a pair (see local-pair.mjs) twice: held to the primary's CPUs ("one":
// what one member alone can do) and free over both ("two"). Both arms must
// produce the same output, compared by digest, and the report gives the time
// of each and their ratio.
//   cpu       one CPU-bound process per guest CPU, each with its own memory
//   compress  one process per guest CPU compressing its own 16 MiB file in tmpfs
//   shells    one worker per guest CPU, each running hundreds of short commands
//   builds    several cargo builds at once, each its own tree of compiler processes
//   vitest    the t3code web unit-test project, with one fork per guest CPU
// BUILD_DISK and VITEST_DISK supply their respective prepared images.
//   node lab/demos/fabric/scenarios.mjs <kernel> <static AArch64 pin> [manifest]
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
import { withPair } from "./local-pair.mjs";

const [kernelPath, pinPath, manifest] = process.argv.slice(2);
const rounds = Number(process.env.ROUNDS ?? 1);
const builds = Number(process.env.BUILDS ?? 10);
const vitestEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", LANG: "C.UTF-8", CI: "1" };

// On a kernel with /proc/<pid>/kw_place each build's subshell notes, when its cargo has finished, the
// scheduler ticks its whole process tree took on each member; the arm's record lists them as `trees`.
const place = `[ ! -r /proc/self/kw_place ] || { read -r l < /proc/self/kw_place; echo "$b $l" > /work/tgt/place$b; }`;
const readTrees = async sh => {
  const lines = (await sh("cat /buildroot/work/tgt/place* /buildroot2/work/tgt/place* 2>/dev/null || true")).split("\n").filter(Boolean);
  // "<build> self a b c d children a b c d": the tree is the subshell and everything it waited for.
  const trees = lines.map(line => line.split(" ")).map(t => [Number(t[0]), ...[0, 1, 2, 3].map(i => Number(t[2 + i]) + Number(t[7 + i]))])
    .sort((a, b) => a[0] - b[0]).map(([build, ...ticks]) => ({ build, ticks: ticks.slice(0, 2) }));
  return trees.length ? { trees } : {};
};
// Each script takes the worker count as $1 and ends by printing the sha256 of what it produced.
const scenarios = {
  cpu: { script: `rm -f /tmp/out*
for j in $(seq $1); do
  awk -v j=$j 'BEGIN { for (i = 0; i < 20000; i++) a[i] = i * j; for (r = 0; r < 8; r++) for (i = 0; i < 20000; i++) s += a[i] % 7; print j, s }' > /tmp/out$j &
done; wait
[ "$(cat /tmp/out* | wc -l)" -eq $1 ] || { echo "only $(cat /tmp/out* | wc -l) of $1 jobs finished" >&2; exit 1; }
cat /tmp/out* | sort -n | sha256sum | cut -d" " -f1` },
  // The inputs differ per worker and are made before the clock starts.
  compress: { prepare: `mkdir -p /tmp/in /tmp/gz
for j in $(seq $1); do [ -s /tmp/in/$j ] || awk -v j=$j 'BEGIN { srand(j); for (i = 0; i < 220000; i++) printf "%d %s line %d of worker %d\\n", int(rand() * 1e9), "payload", i, j }' > /tmp/in/$j; done`,
    script: `rm -f /tmp/gz/*
for j in $(seq $1); do gzip -c /tmp/in/$j > /tmp/gz/$j.gz & done; wait
[ "$(ls /tmp/gz | wc -l)" -eq $1 ] || { echo "compressed $(ls /tmp/gz | wc -l) of $1 files" >&2; exit 1; }
for j in $(seq $1); do gunzip -c /tmp/gz/$j.gz | sha256sum; done | sha256sum | cut -d" " -f1` },
  shells: { script: `rm -rf /tmp/sh; mkdir /tmp/sh
for j in $(seq $1); do
  (i=0; while [ $i -lt 150 ]; do i=$((i + 1)); echo "$j $i $(echo "$j.$i" | sha256sum | cut -c1-8)" | sed "s/^/w/" | grep -c w >/dev/null; echo "$j $i" >> /tmp/sh/$j; done) &
done; wait
[ "$(cat /tmp/sh/* | wc -l)" -eq $(($1 * 150)) ] || { echo "$(cat /tmp/sh/* | wc -l) of $(($1 * 150)) steps finished" >&2; exit 1; }
cat /tmp/sh/* | sort | sha256sum | cut -d" " -f1` },
  // Runs inside the build disk's root, which has no find or ls. Each build has its own target directory.
  builds: { diskEnv: "BUILD_DISK", mount: `set -- tmpfs\n${mountBuildDisk}`, inRoot: inBuildRoot, readResult: readTrees, script: `cd /work/rspack
for b in $(seq ${builds}); do (p=$PIN_A; [ $((b % 2)) = 0 ] || p=$PIN_B; CARGO_TARGET_DIR=/work/tgt/$b $p cargo build --locked --offline -p css-module-lexer >/work/tgt/log$b 2>&1 || echo failed > /work/tgt/failed$b; ${place}) & done; wait
for b in $(seq ${builds}); do [ ! -e /work/tgt/failed$b ] || { echo "build $b failed:" >&2; tail -5 /work/tgt/log$b >&2; exit 1; }; done
libs=""
for b in $(seq ${builds}); do for f in /work/tgt/$b/debug/*.rlib /work/tgt/$b/debug/*/*.rlib /work/tgt/$b/debug/*/*/*.rlib /work/tgt/$b/debug/*/*/*/*.rlib /work/tgt/$b/debug/*/*/*/*/*.rlib; do [ -f "$f" ] && libs="$libs $f"; done; done
[ -n "$libs" ] || { echo "the builds produced no .rlib" >&2; exit 1; }
sha256sum $libs | cut -d" " -f1 | sha256sum | cut -d" " -f1` },
  // The builds scenario with a root per member. Each half prints "build index hash" for its libraries
  // and the halves are put back in build order, so the digest is the one the other arms print.
  roots: { diskEnv: "BUILD_DISK", secondDiskEnv: "BUILD_DISK_B", readResult: readTrees, mount: `set -- tmpfs\n${mountBuildDisk}\n${setupAt("/dev/wdb", "/buildroot2")}`,
    command: masks => [["/buildroot", masks.primary, 1], ["/buildroot2", masks.secondary, 2]].map(([root, mask, first], half) =>
      `(${inBuildRoot(`cd /work/rspack
for b in $(seq ${first} 2 ${builds}); do (CARGO_TARGET_DIR=/work/tgt/$b cargo build --locked --offline -p css-module-lexer >/work/tgt/log$b 2>&1 || echo failed > /work/tgt/failed$b; ${place}) & done; wait
for b in $(seq ${first} 2 ${builds}); do [ ! -e /work/tgt/failed$b ] || { echo "build $b failed:" >&2; tail -5 /work/tgt/log$b >&2; exit 1; }; done
for b in $(seq ${first} 2 ${builds}); do n=0; for f in /work/tgt/$b/debug/*.rlib /work/tgt/$b/debug/*/*.rlib /work/tgt/$b/debug/*/*/*.rlib /work/tgt/$b/debug/*/*/*/*.rlib /work/tgt/$b/debug/*/*/*/*/*.rlib; do [ -f "$f" ] || continue; n=$((n + 1)); echo "$b $n $(sha256sum "$f" | cut -d" " -f1)"; done; done`, `/pin/pin ${mask} `, root)} > /tmp/half${half} || echo failed > /tmp/halffailed${half}) &`).join("\n") +
      `\nwait; [ ! -e /tmp/halffailed0 ] && [ ! -e /tmp/halffailed1 ] || { echo "a half failed" >&2; exit 1; }
[ -s /tmp/half0 ] && [ -s /tmp/half1 ] || { echo "the builds produced no .rlib" >&2; exit 1; }
cat /tmp/half0 /tmp/half1 | sort -n -k1,1 -k2,2 | cut -d" " -f3 | sha256sum | cut -d" " -f1` },
  vitest: {
    diskEnv: "VITEST_DISK",
    mount: `${mountGuestDisk({ readOnly: true })}\nmount -t tmpfs tmpfs /buildroot/tmp`,
    inRoot: (script, prefix) => inGuestRoot(script, vitestEnv, prefix),
    script: `exec /bin/bash /opt/vitest/run.sh "$1"`,
    readResult: async sh => JSON.parse(await sh("cat /buildroot/tmp/vitest-observed.json")),
  },
};

const wanted = process.env.SCENARIOS?.split(",") ?? Object.keys(scenarios).filter(name => {
  const { diskEnv } = scenarios[name];
  return name !== "roots" && (!diskEnv || process.env[diskEnv]);
});
const armNames = (process.env.ARMS ?? "one two").split(" ");
const warm = process.env.WARM === "1";
// Between the warm-up and the timed run of builds: empty every target directory, from outside the roots.
const resetBuilds = `for root in /buildroot /buildroot2; do [ ! -d $root/work/tgt ] || rm -rf $root/work/tgt/* ; done; rm -f /tmp/half[01] /tmp/halffailed[01]`;
const results = [];
let header;
for (const name of wanted) {
  const arms = [];
  if (!scenarios[name]) throw new Error(`Unknown scenario "${name}"`);
  for (let round = 0; round < rounds; round++) for (const arm of round % 2 ? armNames.toReversed() : armNames) {
    // The roots arm of builds is the same work laid out differently, so it is measured as builds.
    const scenario = name === "builds" && arm === "roots" ? scenarios.roots : scenarios[name];
    const disk = [scenario.diskEnv, scenario.secondDiskEnv].filter(Boolean).map(env => {
      if (!process.env[env]) throw new Error(`${name} ${arm} needs ${env}`);
      return process.env[env];
    });
    arms.push(await withPair({ self: import.meta.url, kernelPath, manifest, ...(disk.length && { disk }) }, async ({ sh, measure, report, masks, cpus, log }) => {
      await sh("cat > /tmp/pin && chmod +x /tmp/pin", new Uint8Array(await readFile(pinPath)));
      if (scenario.mount) await sh(scenario.mount);
      if (scenario.prepare) await sh(`set -- ${cpus}\n${scenario.prepare}`);
      header = report();
      let command;
      if (scenario.command) command = scenario.command(masks);
      else if (scenario.inRoot) command = scenario.inRoot(`set -- ${cpus}\n${arm === "split" ? `PIN_A="/pin/pin ${masks.primary}" PIN_B="/pin/pin ${masks.secondary}"\n` : arm === "jobs" ? `PIN_A="/pin/pin job" PIN_B="/pin/pin job"\n` : ""}${scenario.script}`, arm === "one" ? `/pin/pin ${masks.primary} ` : "");
      else {
        await sh("cat > /tmp/scenario.sh", scenario.script);
        command = `${arm === "one" ? `/tmp/pin ${masks.primary} ` : ""}sh /tmp/scenario.sh ${cpus}`;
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
