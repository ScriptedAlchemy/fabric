/**
 * Run the Node test project inside a container, so a test or probe that spawns, signals or kills processes cannot
 * reach anything on the host. The container gets the checkout, its own process and network namespaces, and nothing
 * else of the machine.
 *
 * It does not replace the hardware runs. The federation and browser projects need their own build and Chromium, a
 * native VM needs `/dev/kvm`, Apple Virtualization needs the macOS host, and RoCEv2 needs its devices. Those tests
 * report their capability skips here.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));

/** Pinned by index digest, like the native VM recipe's images. Its Node satisfies this repository's engine range. */
export const containerImage =
  "docker.io/library/node:24.23-trixie@sha256:7d914ef53d195fe50cf52f47cf5c3db456b81979a83ebee005f89c88ec2a63e6";

/**
 * What the Node project needs beyond Node: git for temporary repositories, python3 and a C compiler for the Span
 * shims. The pinned image ships all of them, and the run checks for them rather than installing anything, because
 * a container with no network cannot install and a missing tool would otherwise turn into silent test skips.
 */
export const containerTools = ["git", "python3", "cc"];

function quote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * The run arguments, so a test can check them without starting a container. The checkout is the only host path
 * mounted. Docker gives each container its own process namespace, so a group signal cannot leave it. `--network none`
 * leaves only loopback, which is all the loopback providers need, and no route to the user's network.
 */
export function containerPlan(argv = [], { image = containerImage, uid = process.getuid?.() ?? 0, gid = process.getgid?.() ?? 0, kvm = false } = {}) {
  const selectors = argv.filter(argument => argument !== "--kvm");
  if (selectors.some(argument => argument === "--project" || argument.startsWith("--project="))) {
    throw new TypeError("The container runs the Node project. Run the federation and browser projects on a host.");
  }
  const script = [
    "set -e",
    `mode=$(node -p 'require("node:fs").statSync(".").mode')`,
    'if (( (mode & 0022) && !(mode & 01000) )); then',
    '  echo "The container cannot stage a release cache below a checkout others can write without the sticky bit. Use a private checkout." >&2',
    "  exit 1",
    "fi",
    // Fail on the missing tool rather than on whatever test needs it first.
    `for tool in ${containerTools.join(" ")}; do command -v "$tool" >/dev/null || { echo "the container image has no $tool" >&2; exit 1; }; done`,
    'TMPDIR="$(mktemp -d /work/.tc.XXXXXX)"',
    `trap 'rm -rf -- "$TMPDIR"' EXIT`,
    "export TMPDIR",
    "export FABRIC_TEST_OFFLINE=1",
    `node scripts/test.mjs --project node ${selectors.map(quote).join(" ")}`,
  ].join("\n");
  return [
    "run", "--rm", "--init",
    "--network", "none",
    "--pids-limit", "4096",
    "--user", `${uid}:${gid}`,
    "--volume", `${root}:/work`,
    "--workdir", "/work",
    "--env", "HOME=/tmp",
    "--env", "npm_config_cache=/tmp/npm",
    ...(kvm ? ["--device", "/dev/kvm"] : []),
    image, "bash", "-lc", script,
  ];
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("Usage: npm run test:container -- [--kvm] [test paths or quoted globs]");
    console.log("Use a built checkout that other users cannot write, or one protected by the sticky bit.");
  } else if (spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" }).status !== 0) {
    console.error("needs Docker to run the tests in a container");
    process.exitCode = 1;
  } else {
    try {
      execFileSync("docker", containerPlan(argv, { kvm: argv.includes("--kvm") }), { stdio: "inherit" });
    } catch (error) {
      process.exitCode = typeof error.status === "number" ? error.status : 1;
    }
  }
}
