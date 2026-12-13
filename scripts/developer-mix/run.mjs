import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const rspack = "adef82d5ce8b676bf980cf019ca89b5c4a9ac973";
const t3code = "1aeee2d73bea54fbc15c2e31d7f5b6cb47174e5d";
const { values: { image, out, provider, peer, only, "t3-package": packages } } = parseArgs({ options: {
  image: { type: "string" }, out: { type: "string" }, provider: { type: "string" }, peer: { type: "string" },
  only: { type: "string" }, "t3-package": { type: "string", multiple: true, default: [] },
} });
if (packages.length && ((only && only !== "t3code") || new Set(packages).size !== packages.length ||
    packages.some(path => !/^(?:(?:apps|packages|infra)\/)?[a-z0-9-]+$/.test(path)))) {
  throw new Error("Pass distinct T3 workspace package directories.");
}
const testCommand = packages.length ? `failed=0
for directory in ${packages.join(" ")}; do
  echo "Testing $directory"
  (cd "$directory" && pnpm test) || failed=1
done
exit "$failed"` : "pnpm test";
const browserJob = only === "interact" ? "interact" : "browser";
const jobs = [
  ["rspack", 9, 32768, provider, `export PATH=/opt/rs-pm/node_modules/.bin:/root/.cargo/bin:$PATH
cd /work/rspack
test "$(git rev-parse HEAD)" = ${rspack}
pnpm run build:cli:dev
cd examples/basic
pnpm run build
node dist/index.js | grep -Fx 'Debugging Rspack'`],
  ["t3code", 8, 24576, peer ?? provider, `stage=setup
trap 'printf "T3 stage=%s exit=%s\\n" "$stage" "$?"' EXIT
if [[ $(id -u) != 0 ]] || ! grep -Fxqs 'fabric.control' /sys/class/virtio-ports/*/name; then
  echo 'T3 setup requires root in a native Fabric guest'
  exit 1
fi
grep -Fxq '127.0.0.1 localhost.' /etc/hosts || printf '127.0.0.1 localhost.\\n' >>/etc/hosts
export PATH=/opt/t3-pm/node_modules/.bin:$PATH
stage=clone
cd /work
git clone --no-local file:///opt/t3.git t3code
cd t3code
test "$(git rev-parse HEAD)" = ${t3code}
cat /proc/uptime > /out/clone

stage=restore
export HOME=/work/home TMPDIR=/work/tmp
npm_mode=$(node <<'ROUTES'
const { readFileSync } = require('node:fs');
function read(path) {
  try { return readFileSync(path, 'utf8').trim(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return '';
  }
}
const rows = path => read(path).split('\\n').map(line => line.trim().split(/\\s+/));
function usable(device, flags) {
  const bits = parseInt(flags, 16);
  if (device === 'lo' || !(bits & 1) || (bits & 0x200)) return false; // RTF_UP, RTF_REJECT
  return ['up', 'unknown'].includes(read('/sys/class/net/' + device + '/operstate'));
}
const ipv4 = rows('/proc/net/route').some(([device, destination, , flags, , , , mask]) =>
  destination === '00000000' && mask === '00000000' && usable(device, flags));
const ipv6 = rows('/proc/net/ipv6_route').some(([destination, prefix, , , , , , , flags, device]) =>
  destination === '0'.repeat(32) && prefix === '00' && usable(device, flags));
console.log(ipv4 || ipv6 ? 'online' : 'offline');
ROUTES
)
if [[ $npm_mode == offline ]]; then
  export npm_config_offline=true
else
  unset npm_config_offline
fi
mkdir -m 0700 "$HOME" "$TMPDIR" "$HOME/.cache"
cp -a /root/.cache/ms-playwright "$HOME/.cache/"
chown -Rh 1000:1000 "$HOME" "$TMPDIR" /work/t3code
run_as_t3=(setpriv --reuid 1000 --regid 1000 --clear-groups)
"\${run_as_t3[@]}" /bin/bash -ec '
  id
  printf "HOME=%s TMPDIR=%s npm_config_offline=%s\\n" "$HOME" "$TMPDIR" "\${npm_config_offline-unset}"
  exec tar -xf /opt/t3-deps.tar
'

cat /proc/uptime > /out/tests
stage=tests
"\${run_as_t3[@]}" /bin/bash -euo pipefail -c "$1"`],
  [browserJob, 3, 4096, provider, `node <<'BROWSER'
${readFileSync(new URL(browserJob + ".cjs", import.meta.url), "utf8")}
BROWSER`],
];
if (!image || !out || !provider || peer === provider || (only && !jobs.some(([id]) => id === only))) {
  throw new Error("Use --image REF --out NEW_DIR --provider NAME [--peer NAME] [--only rspack|t3code|browser|interact]");
}
const groups = jobs.filter(([id]) => !only || only === id).map(([id, cpus, memoryMiB, provider, work]) => ({
  id, cpus, memoryMiB, provider,
  outputs: ["boot", "start", "end", "log", ...(id === "t3code" ? ["clone", "tests"] : [])].map(path => ({ path })),
  command: ["/bin/bash", "-c", `set -eu
export HOME=/root CI=true CARGO_NET_OFFLINE=true CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
cat /proc/sys/kernel/random/boot_id >/out/boot
${id === "t3code" ? "touch /out/clone /out/tests" : ""}
cat /proc/uptime >/out/start
set +e
(
set -eo pipefail
${work}
) >/tmp/job.log 2>&1
status=$?
set -e
echo "$status $(cat /proc/uptime)" >/out/end
cp /tmp/job.log /out/log`, ...(id === "t3code" ? ["t3code", testCommand] : [])],
}));
mkdirSync(out);
const plan = resolve(out, "plan.json");
const output = resolve(out, "outputs");
writeFileSync(plan, JSON.stringify({ groups }, null, 2));
const cli = fileURLToPath(new URL("../../packages/cli/dist/cli/main.mjs", import.meta.url));
const result = spawnSync(process.execPath, [cli, "groups", plan, "--image", image, "--out", output, "--deadline", "30m", "--json"],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 16 << 20 });
writeFileSync(join(out, "receipts.json"), result.stdout ?? "");
if (result.status !== 0) throw result.error ?? new Error(result.stdout || "Groups failed");
const receipts = JSON.parse(result.stdout);
if (!receipts.published) throw new Error("Unpublished run");
const runs = groups.map(({ id, provider, cpus }) => {
  const receipt = receipts.groups.find(group => group.id === id)?.outcome?.receipt;
  if (receipt?.provider?.name !== provider || receipt.backend.kind !== "native-vm" || receipt.placement.onlineCpus !== cpus) {
    throw new Error("Wrong placement for " + id);
  }
  const file = name => join(output, id, name);
  const read = name => readFileSync(file(name), "utf8").trim();
  const [exit, end] = read("end").split(" ").map(Number);
  const start = parseFloat(read("start"));
  const log = read("log");
  if (exit !== 0) console.error(id, log.slice(-3000));
  const run = { id, provider, cpus, boot: read("boot"), exit, startMs: statSync(file("start")).mtimeMs,
    endMs: statSync(file("end")).mtimeMs, seconds: end - start };
  if (exit === 0 && id === "browser") {
    const pages = log.split("\n").map(line => JSON.parse(line));
    if (pages.length !== 89 || pages[0].title !== "Rspack" || pages[1].title !== "T3 Code") throw new Error("Missing documentation");
    run.pages = pages.length;
    run.firstRenderMs = pages[0].renderedMs;
    run.pageP95Ms = pages.map(page => page.pageMs).sort((a, b) => a - b)[Math.ceil(pages.length * 0.95) - 1];
  }
  if (exit === 0 && id === "interact") {
    const interaction = JSON.parse(log);
    if (interaction.mode !== "workload" || interaction.ok !== true) throw new Error("Incomplete interaction workload");
    run.actions = interaction.actions.length;
  }
  if (id === "t3code") {
    const clone = read("clone"), tests = read("tests");
    if (clone) run.cloneSeconds = parseFloat(clone) - start;
    if (tests) {
      run.testsStartMs = statSync(file("tests")).mtimeMs;
      run.testSeconds = end - parseFloat(tests);
    }
  }
  return run;
});
const overlapMs = only === "interact" ? undefined :
  Math.min(...runs.map(run => run.endMs)) - Math.max(...runs.map(run => run.startMs));
const successful = runs.every(run => run.exit === 0) && new Set(runs.map(run => run.boot)).size === runs.length &&
  (overlapMs === undefined || overlapMs > 0);
const testsStartMs = runs.find(run => run.id === "t3code")?.testsStartMs;
const testOverlapMs = !only && testsStartMs ? Math.max(0, Math.min(...runs.map(run => run.endMs)) -
  Math.max(testsStartMs, ...runs.map(run => run.startMs))) : undefined;
const ok = successful && (only !== undefined || testOverlapMs > 0);
const report = { ok, testOverlapMs, ...(packages.length && { packages }), image, rspack, t3code, elapsedMs: receipts.elapsedMs, overlapMs, runs };
writeFileSync(join(out, "result.json"), JSON.stringify(report, null, 2));
console.log(report);
if (!ok) process.exitCode = 1;
