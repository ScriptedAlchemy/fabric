import { execFile } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { createFabric } from "@fabric/cli/sdk";
import { jobs } from "./pipeline.mjs";

// Run Fabric's CI on the fleet and report each job to GitHub as a commit status.
//   node ci/run.mjs --pr 74 [--job checks] [--report]
// Run this from a trusted checkout. The pull request's code runs only inside guests, and its own ci/ is ignored.
const repository = "ScriptedAlchemy/fabric";
const exec = promisify(execFile);

const quote = argument => `'${argument.replaceAll("'", "'\\''")}'`;

/**
 * Root only prepares the guest. The job runs without privileges, and private networks stay out of its reach.
 * Its checkout and temporary files sit on the work disk's ext4, because the suite refuses to stage on an overlay.
 */
export function guestScript(commands) {
  const steps = commands.map(command => {
    const line = command.map(quote).join(" ");
    return `echo ${quote(`::: ${command.join(" ")}`)} >&2; ${line} || { code=$?; echo ${quote(`failed: ${command.join(" ")}`)} >&2; exit $code; }`;
  });
  return `set -eu
ulimit -n 65536
tr -d - < /proc/sys/kernel/random/boot_id > /etc/machine-id
ip route add 10.0.2.3/32 dev eth0
for range in 10.0.2.0/25 10.0.2.128/25 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16; do ip route add prohibit $range; done
echo 1 > /proc/sys/net/ipv6/conf/eth0/disable_ipv6
for device in /sys/block/vd*; do if [ "$(cat "$device/serial")" = fabric-work ]; then disk=/dev/\${device##*/}; fi; done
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
exec setpriv --reuid=runner --regid=runner --init-groups --no-new-privs env HOME=/home/runner CI=true bash -c ${quote(steps.join("\n"))}`;
}

/** What a commit status says. GitHub keeps 140 characters. */
export function outcome({ exitCode, id, stderr }) {
  const failed = stderr.toString().match(/^failed: .*$/gm)?.at(-1);
  const job = id ? ` · fabric logs ${id.slice(0, 8)}` : "";
  if (exitCode === 0) return { state: "success", description: `passed${job}` };
  return { state: exitCode === null ? "error" : "failure", description: `${(failed ?? "did not finish").slice(0, 100)}${job}` };
}

async function github(path, body) {
  const fields = Object.entries(body ?? {}).flatMap(([key, value]) => ["-f", `${key}=${value}`]);
  const { stdout } = await exec("gh", ["api", `repos/${repository}/${path}`, ...fields]);
  return JSON.parse(stdout);
}

/** The commit a branch points at now. The pulls API can answer with the head from before a recent push. */
async function tip(branch) {
  const { stdout } = await exec("git", ["ls-remote", "--exit-code", `https://github.com/${repository}`, `refs/heads/${branch}`]);
  return stdout.split("\t")[0];
}

/** Check out HEAD merged into BASE, as GitHub would test it. */
async function checkout({ number, base, head }, state) {
  const mirror = join(state, "repository.git"), directory = join(state, `pr-${number}-${process.pid}`);
  const git = async (...args) => (await exec("git", ["-C", mirror, ...args])).stdout.trim();
  await mkdir(state, { recursive: true, mode: 0o700 });
  await exec("git", ["init", "-q", "--bare", mirror]);
  await git("fetch", "-q", "--no-tags", `https://github.com/${repository}`, base, head);
  const tree = await git("merge-tree", "--write-tree", base, head);
  const commit = await git("-c", "user.name=Fabric CI", "-c", "user.email=ci@localhost", "commit-tree", tree, "-p", base, "-p", head, "-m", `Test #${number}`);
  const ref = `refs/ci/${number}-${process.pid}`;
  await git("update-ref", ref, commit);
  // A shallow clone of its own, so the job sees a plain checkout and nothing of the mirror.
  await exec("git", ["init", "-q", directory]);
  await exec("git", ["-C", directory, "fetch", "-q", "--depth=1", `file://${mirror}`, ref]);
  await exec("git", ["-C", directory, "checkout", "-q", "--detach", "FETCH_HEAD"]);
  return { directory, async [Symbol.asyncDispose]() {
    await rm(directory, { recursive: true, force: true });
    await git("update-ref", "-d", ref);
  } };
}

export async function runPullRequest(number, { only = Object.keys(jobs), report = false, state = join(homedir(), ".local/share/fabric-ci/pipeline"), signal } = {}) {
  const pull = await github(`pulls/${number}`);
  if (pull.head.repo?.full_name !== repository) throw new Error(`#${number} comes from another repository. Its code never reaches the fleet.`);
  const [base, head] = await Promise.all([tip(pull.base.ref), tip(pull.head.ref)]);
  console.log(`#${number} at ${head} merged into ${pull.base.ref} at ${base}`);
  const status = (name, body) => report && github(`statuses/${head}`, { context: `fabric/${name}`, ...body });
  await using source = await checkout({ number, base, head }, resolve(state));
  await using fabric = createFabric({ project: source.directory });
  const results = await Promise.all(only.map(async name => {
    const { commands, ...resources } = jobs[name];
    await status(name, { state: "pending", description: "running on Fabric" });
    const started = Date.now();
    const result = await fabric.run("bash", ["-c", guestScript(commands)],
      { ...resources, placement: "fleet", network: "direct", user: "0:0", deadline: "30m", ...(signal && { signal }) })
      .then(value => ({ ...outcome(value), output: value.stdout.toString().slice(-3000) + value.stderr.toString().slice(-3000) }),
        error => ({ state: "error", description: error.message.slice(0, 140), output: "" }));
    await status(name, { state: result.state, description: result.description });
    console.log(`${result.state} ${name} in ${Math.round((Date.now() - started) / 1000)} s: ${result.description}`);
    if (result.state !== "success") console.log(result.output);
    return result;
  }));
  return results.every(result => result.state === "success");
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { pr: { type: "string" }, job: { type: "string", multiple: true }, report: { type: "boolean" } } });
  const unknown = values.job?.find(name => !Object.hasOwn(jobs, name));
  if (!/^\d+$/.test(values.pr ?? "") || unknown) throw new Error(`Usage: run.mjs --pr NUMBER [--job ${Object.keys(jobs).join("|")}] [--report]`);
  if (!await runPullRequest(Number(values.pr), { ...(values.job && { only: values.job }), report: values.report })) process.exitCode = 1;
}
