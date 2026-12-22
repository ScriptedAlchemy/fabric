import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSpanProof } from "../build-span.mjs";

// Install the CI runner's tools on their public base with fabric-job, then run what this repository's Linux CI jobs run.
//   node scripts/fleet-ci/setup-check.mjs arm64|amd64 [FABRIC RUN OPTION...]
// Takes the committed tree of this checkout. Options go to `fabric run`, such as --on NAME. Without one the guest is local,
// on a disk of FABRIC_WORK_DISK_MIB; 24576 is enough. FABRIC names another CLI than the one on PATH.
// Each step reports its seconds and the bytes that the job received, so a missing tool and a costly download both show.

const checkout = fileURLToPath(new URL("../..", import.meta.url));

export const baseOf = script => /^# base: (docker\.io\/library\/node:\S+@sha256:[0-9a-f]{64})$/m.exec(script)?.[1];

// As in a member of the live Span: root starts the launcher in a cgroup of its own.
const guest = String.raw`#!/bin/bash
set -euo pipefail
install -m 755 /fabric/inputs/launcher /usr/local/bin/fabric-job
for controller in memory pids cpuset; do echo +$controller > /sys/fs/cgroup/cgroup.subtree_control || [ $controller = cpuset ]; done
mkdir -p /span-local /home/runner/_work /home/runner/.cache /check
cp /fabric/inputs/* /check/; chmod 755 /check /check/*
own=$(mktemp -d /sys/fs/cgroup/check-XXXXXX); echo $$ > "$own/cgroup.procs"
exec fabric-job --memory-mib 8192 --cpus $(($(nproc) < 8 ? $(nproc) : 8)) --user root --bind /check:/check:ro \
  --disk /home/runner/_work --disk /home/runner/.cache -- bash /check/job
`;

const job = String.raw`#!/bin/bash
set -uo pipefail
received() { cat /sys/class/net/eth0/statistics/rx_bytes; }
failed=0
step() {
  local name=$1 began=$SECONDS bytes status=0; shift; bytes=$(received)
  "$@" || status=$?
  [ $status = 0 ] || failed=1
  echo "STEP $name: exit $status, $((SECONDS - began)) s, $((($(received) - bytes) / 1000000)) MB received"
}
if [ "$(id -u)" = 0 ]; then
  step setup env -i HOME=/root PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin /check/setup
  [ $failed = 0 ] || exit 1
  chown runner:runner /home/runner/_work /home/runner/.cache
  exec setpriv --reuid=runner --regid=runner --init-groups --no-new-privs env -i HOME=/home/runner USER=runner CI=true $(cat /etc/environment) bash /check/job
fi
mkdir /home/runner/_work/fabric; cd /home/runner/_work/fabric || exit 1
tar -xf /check/source
git init -q . && git add -A && git -c user.name=check -c user.email=check@invalid commit -qm check
step "npm ci" npm ci --no-audit --no-fund
step "Go modules" node scripts/go-download.mjs native/bazel native/vm-image/agent native/vz/network scripts/fleet-ci/coordinator
if [ "$(uname -m)" = x86_64 ]; then step Chromium npm exec -- playwright install --only-shell chromium; fi
# As in the smoke jobs. Without a build, about 140 tests skip.
mkdir -p build; for file in unkernel.wasm unkernel-memory64.wasm; do gzip -dc ".github/kernel/$file.gz" > "build/$file"; done
step build npm run build
step "npm test" npm test
race() { (cd "$1" && go test -race ./...); }
for module in native/vz/network scripts/fleet-ci/coordinator native/span native/bazel; do step "Go tests in $module" race $module; done
if [ "$(uname -m)" = aarch64 ]; then step helpers node scripts/build-native.mjs --helpers-only /home/runner/_work/helpers; fi
if [ "$(uname -m)" = x86_64 ]; then FABRIC_HOME=/home/runner/_work/home step demos npm run test:demos; fi
step "guest image" scripts/build-native-vm-image.sh "$([ "$(uname -m)" = x86_64 ] && echo x86_64 || echo arm64)"
exit $failed
`;

if (import.meta.main) {
  const [architecture, ...options] = process.argv.slice(2);
  if (!["arm64", "amd64"].includes(architecture)) throw new Error("Usage: setup-check.mjs arm64|amd64 [FABRIC RUN OPTION...]");
  const setup = fileURLToPath(new URL("setup.sh", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "fabric-setup-check-"));
  try {
    const inputs = { launcher: buildSpanProof(directory, architecture), setup };
    for (const [name, text] of Object.entries({ guest, job })) writeFileSync(inputs[name] = join(directory, name), text);
    execFileSync("git", ["archive", "--output", inputs.source = join(directory, "source.tar"), "HEAD"], { cwd: checkout });
    const { status, error } = spawnSync(process.env.FABRIC ?? "fabric", ["run", "--no-project", "--network", "direct",
      "--platform", `linux/${architecture}`, "--image", baseOf(readFileSync(setup, "utf8")), "--user", "0:0", "--cpus", "8",
      "--memory-mib", "10240", "--timeout", "2h", ...options, ...Object.entries(inputs).flatMap(([name, file]) => ["--input", `${name}=${file}`]),
      "--", "bash", "/fabric/inputs/guest"], { stdio: ["ignore", "inherit", "inherit"] });
    if (error) throw error;
    process.exitCode = status ?? 1;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
