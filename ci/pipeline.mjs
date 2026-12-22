// Fabric's CI as data, and the pure decisions the runner makes about it. Importing this file runs nothing.
// Each job runs its steps in order in a fresh native guest with a private copy of the commit.
// A step is an argv array, or { name, script } for a Bash script that the status names by `name`.

// Image IDs, not tags, so a retag on the submitter cannot change what a job runs. Build them from
// scripts/fleet-ci/Dockerfile as docs/operators/fleet-ci.md describes, and update these IDs with it.
const x64 = { image: "sha256:4434cdda1b510d8ae0f7eb92ebdf5e4d6d63f3da5154aae214f28d6bcbc70170", platform: "linux/amd64", requires: ["amd64"] };
const arm64 = { image: "sha256:90edadfbf6f2a5380c06b3d68414b759acfdd225fb553f57371688cdead7fd0c", platform: "linux/arm64", requires: ["arm64"] };

const install = ["npm", "ci", "--no-audit", "--no-fund"];
const kernel = {
  name: "restore the checked-in Wasm kernel pair",
  script: `output=$(mktemp)
GITHUB_OUTPUT=$output node scripts/fleet-ci/kernel-inputs.mjs
if ! grep -qx seed=true "$output"; then
  echo "The Wasm kernel inputs differ from .github/kernel/inputs, so the checked-in kernel pair does not apply. A kernel build is needed: run scripts/build-kernel.sh and update .github/kernel." >&2
  exit 1
fi
mkdir -p build
for file in unkernel.wasm unkernel-memory64.wasm; do gzip -dc ".github/kernel/$file.gz" > "build/$file"; done
sha256sum -c .github/kernel/SHA256SUMS`,
};

// Go never retries a download, and both the build and the suite compile the Bazel helper.
const goModules = (...more) => ["node", "scripts/go-download.mjs", "native/bazel", ...more];
const chromium = ["npm", "exec", "--", "playwright", "install", "--only-shell", "chromium"];
const build = ["npm", "run", "build"];

/** The suite in parts that run at once, each in its own guest. Together they select every test file once. */
export const suiteParts = {
  packages: ["packages", "third_party"],
  "a-l": ["test/[a-l]*"],
  "m-z": ["test/[m-z]*"],
  remotes: ["--project", "federation", "--project", "browser"],
};

export const jobs = {
  checks: { ...x64, cpus: 4, memoryMiB: 8192, timeout: "35m", steps: [install, ["npm", "run", "typecheck"], goModules(), ["npm", "test"]] },
  go: { ...x64, cpus: 4, memoryMiB: 8192, timeout: "35m", steps: [
    goModules("native/vz/network", "scripts/fleet-ci/coordinator"),
    ["go", "-C", "native/vz/network", "test", "-race", "./..."],
    ["go", "-C", "scripts/fleet-ci/coordinator", "test", "-mod=readonly", "-race", "./..."],
    ["go", "-C", "native/span", "test", "-race", "./..."],
    ["go", "-C", "native/bazel", "test", "-race", "./..."],
  ] },
  // Test providers refuse guests while the CPU is saturated, so the suite gets twice the CPUs its concurrency uses.
  "smoke-x64": { ...x64, cpus: 8, memoryMiB: 8192, timeout: "35m", steps: [install, kernel, chromium, goModules(), build, ["env", "FABRIC_TEST_CONCURRENCY=4", "npm", "test"]] },
  // /tmp is on the work disk, as runner.temp is in the workflow.
  "smoke-x64-demos": { ...x64, cpus: 4, memoryMiB: 8192, timeout: "35m", steps: [install, kernel, chromium, goModules(), build, ["env", "FABRIC_HOME=/tmp/fabric-home", "npm", "run", "test:demos"]] },
  ...Object.fromEntries(Object.entries(suiteParts).map(([part, selectors]) => [`smoke-arm64-${part}`,
    { ...arm64, cpus: 4, memoryMiB: 6144, timeout: "35m", steps: [install, kernel, goModules(), build, ["env", "FABRIC_TEST_CONCURRENCY=2", "npm", "test", "--", ...selectors]] }])),
  "linux-helpers": { ...arm64, cpus: 2, memoryMiB: 2048, timeout: "15m", steps: [
    ["node", "scripts/build-native.mjs", "--helpers-only", "native-assets/linux-arm64"],
  ] },
};

const quote = argument => `'${argument.replaceAll("'", "'\\''")}'`;
const stepName = step => Array.isArray(step) ? step.join(" ") : step.name;

/** The unprivileged part of a job. It names each step and its start time on stderr and stops at the first that fails, with its status. */
export function jobScript(steps) {
  return steps.map(step => {
    const line = Array.isArray(step) ? step.map(quote).join(" ") : `bash -euo pipefail -c ${quote(step.script)}`;
    return `echo ${quote(`::: ${stepName(step)}`)} "(at $SECONDS s)" >&2
${line} || { code=$?; echo ${quote(`failed: ${stepName(step)}`)} >&2; exit $code; }`;
  }).join("\n");
}

/**
 * The guest's whole script. Root only prepares the guest, as scripts/fleet-ci/start.sh does: private networks
 * become unreachable, and the job's files and temporary files move to the work disk's ext4, because the suite
 * refuses to stage on an overlay. The job then runs as the runner user with no_new_privs.
 */
export function guestScript(steps) {
  return `set -eu
ulimit -n 65536
tr -d - < /proc/sys/kernel/random/boot_id > /etc/machine-id
chmod 0644 /etc/machine-id
ip route add 10.0.2.3/32 dev eth0
for range in 10.0.2.0/25 10.0.2.128/25 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16; do ip route add prohibit $range; done
echo 1 > /proc/sys/net/ipv6/conf/eth0/disable_ipv6
disk=
for device in /sys/block/vd*; do if [ "$(cat "$device/serial")" = fabric-work ]; then disk=/dev/\${device##*/}; fi; done
[ -n "$disk" ] || { echo "No private Fabric work disk" >&2; exit 1; }
mount -t ext4 -o nodiscard "$disk" /mnt
mkdir -m 1777 /mnt/tmp
install -o runner -g runner -m 700 -d /mnt/job /mnt/cache /home/runner/.cache /home/runner/_work
cp -a /workspace/. /mnt/job/
chown -R runner:runner /mnt/job
mount --bind /mnt/tmp /tmp
mount --bind /mnt/cache /home/runner/.cache
mount --bind /mnt/job /home/runner/_work
umount /mnt
cd /home/runner/_work
exec setpriv --reuid=runner --regid=runner --init-groups --no-new-privs env HOME=/home/runner CI=true bash -c ${quote(jobScript(steps))}`;
}

/**
 * The commit status for a job's result, from the job record the Fabric CLI settled. Only a confirmed exit 0 passes.
 * A refused job is an error with `neverStarted`: no provider accepted it, so the runner can submit it again.
 * Any other job without a confirmed exit is an error that names its state, and the runner never runs it again.
 * `cancelled` means the runner itself was stopped. GitHub keeps 140 characters of a description.
 */
export function outcome({ id, settled, stderr, cancelled = false }) {
  const job = id ? ` · fabric explain ${id.slice(0, 8)}` : "";
  if (cancelled) return { state: "error", description: `cancelled, not retried${job}` };
  if (settled?.state === "succeeded") return { state: "success", description: `passed${job}` };
  if (settled?.state === "failed" && settled.exitCode !== undefined) {
    const step = String(stderr ?? "").match(/^failed: .*$/gm)?.at(-1) ?? `exit ${settled.exitCode}`;
    return { state: "failure", description: `${step.slice(0, 100)}${job}` };
  }
  if (settled?.state === "refused") return { state: "error", neverStarted: true, description: `refused, never started${job}` };
  return { state: "error", description: `${settled ? `${settled.state}, outcome unconfirmed` : "no outcome"}, not retried${job}` };
}

/**
 * The commits to test. The head must come from `repository` itself, because a fork's code never reaches the fleet.
 * Each SHA comes from `tips`, the branch heads Git reports now: the pulls API can answer with a head from before a push.
 */
export function pullRequestCommits(pull, repository, tips) {
  if (pull.head.repo?.full_name !== repository) {
    throw new Error(`#${pull.number} comes from ${pull.head.repo?.full_name ?? "a deleted repository"}. Its code never reaches the fleet.`);
  }
  const base = tips[pull.base.ref], head = tips[pull.head.ref];
  if (!base || !head) throw new Error(`#${pull.number} names a branch that Git no longer reports.`);
  return { base, head };
}
