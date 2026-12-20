import { spawnSync } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { launchChromium } from "../demos/consumer/chromium.mjs";

const allowedSkips = new Set([
  "needs Chromium",
  "needs RDMA",
  "needs KVM",
  "needs KVM, where the host sees which files the VM holds open",
  "needs a native VM and /dev/shm",
  "needs Linux",
  "needs /dev/shm",
  "needs Linux, whose sysfs and mount table are the evidence",
  "needs /dev/shm and Linux filesystem types",
  "needs a Linux host, where a work disk is allocated with fallocate and formatted with mkfs.ext4",
  "needs Linux /proc",
  "needs Linux RLIMIT_NOFILE",
  "needs an ARM64 Linux C compiler",
  "needs the native peer engine",
  "needs Linux child subreaping",
  "needs Linux tmpfs",
  "needs ARM64 KVM for native Span",
  "needs a physical Linux ARM64 host",
  "needs a C compiler",
  "needs python3",
  "hypervisor is vz",
  "needs Apple Virtualization",
  "needs Node and RDMA development headers",
  "needs three available cores",
  "arm64-64k image has not been built",
  "root opens any file",
]);

const requiresLinux = new Set([
  "needs Linux",
  "needs Linux, whose sysfs and mount table are the evidence",
  "needs /dev/shm and Linux filesystem types",
  "needs a Linux host, where a work disk is allocated with fallocate and formatted with mkfs.ext4",
  "needs Linux /proc",
  "needs Linux RLIMIT_NOFILE",
  "needs the native peer engine",
  "needs Linux child subreaping",
  "needs Linux tmpfs",
]);

const requiresKvm = new Set([
  "needs KVM",
  "needs KVM, where the host sees which files the VM holds open",
  "hypervisor is vz",
]);

/**
 * The environment each step runs in. The gate gives every step its own cache directory. On Linux, Playwright looks for
 * its browsers under that directory, so the steps also need to be told where the browsers really are. Without that,
 * a host with Chromium installed ran every browser check as "needs Chromium" and the gate passed.
 */
export function gateEnvironment(work, base = process.env, platform = process.platform, home = homedir()) {
  const env = { ...base, FABRIC_HOME: join(work, "home"), XDG_CACHE_HOME: join(work, "cache") };
  delete env.UNKERNEL_BUILD_DIR;
  if (platform === "linux" && !env.PLAYWRIGHT_BROWSERS_PATH) {
    env.PLAYWRIGHT_BROWSERS_PATH = join(base.XDG_CACHE_HOME || join(home, ".cache"), "ms-playwright");
  }
  return env;
}

/** A capability skip is accepted only while this host lacks the capability. */
export function gateAllowsSkip(reason, {
  chromium = false, platform = process.platform, arch = process.arch, kvm = false, shm = existsSync("/dev/shm"),
} = {}) {
  if (!allowedSkips.has(reason)) return false;
  if (reason === "needs Chromium" && chromium) return false;
  if (platform === "linux") {
    if (requiresLinux.has(reason)) return false;
    if (reason === "needs /dev/shm" && shm) return false;
    if (reason === "needs an ARM64 Linux C compiler" && arch === "arm64") return false;
    if (reason === "needs a physical Linux ARM64 host" && arch === "arm64") return false;
    if (reason === "needs ARM64 KVM for native Span" && arch === "arm64" && kvm) return false;
  }
  if (reason === "needs a native VM and /dev/shm" && kvm && shm) return false;
  if (kvm && requiresKvm.has(reason)) return false;
  return true;
}

/**
 * What the gate prints for a failed step: every line that reports a failed test, then the end of the output. `npm test`
 * runs the node tests and then Rstest, so a failure in the first half is thousands of lines above the end, and a gate
 * that printed only the end once failed without naming the test.
 */
export function gateFailureReport(output, tail = 100) {
  const lines = stripVTControlCharacters(output).trimEnd().split("\n");
  const failed = [...new Set(lines.filter(line => /^\s*(?:✖|✗|×|not ok\b)/u.test(line)).map(line => line.trim()))];
  const summary = lines.lastIndexOf("✖ failing tests:");
  const details = summary < 0 ? [] : lines.slice(summary + 1, Math.min(summary + 41, lines.length - tail));
  return [...(failed.length ? ["Failed tests:", ...failed, ""] : []), ...details, ...lines.slice(-tail)].join("\n");
}

export function gateSkips(output, capabilities = { chromium: false }) {
  return [...stripVTControlCharacters(output).matchAll(/^\s*﹣ [^\r\n]+/gm)].map(([line]) => {
    const marker = line.lastIndexOf(" # ");
    return marker < 0 ? undefined : line.slice(marker + 3).trim();
  }).map(reason => ({ reason: reason || "unspecified", allowed: gateAllowsSkip(reason, capabilities) }));
}

const root = fileURLToPath(new URL("../", import.meta.url));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function cleanBuild() {
  const workspaces = readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(root, "packages", entry.name, "package.json")));
  for (const { name } of workspaces) rmSync(join(root, "packages", name, "dist"), { recursive: true, force: true });
  rmSync(join(root, "dist"), { recursive: true, force: true });
  return [npm, "run", "build"];
}


async function main() {
  const work = mkdtempSync(join(tmpdir(), "fabric-gate-"));
  const env = gateEnvironment(work);
  // Probe once, in this process. A step that then reports "needs Chromium" on a host that has it fails the gate.
  const browser = await launchChromium();
  await browser?.close();
  let kvm = false;
  if (process.platform === "linux") {
    try {
      accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
      kvm = true;
    } catch {}
  }
  const capabilities = { chromium: Boolean(browser), platform: process.platform, arch: process.arch, kvm, shm: existsSync("/dev/shm") };
  const filesystem = () => [process.execPath, "scripts/filesystem-smoke.mjs", ...(capabilities.chromium ? [] : ["--node-only"])];
  const steps = [
    ["build", cleanBuild],
    ["images", () => [process.execPath, "scripts/build-native-vm-images.mjs"]],
    ["test", () => [npm, "test"]],
    ["demos", () => [npm, "run", "test:demos"]],
    ["filesystem", filesystem],
    ["native", () => [process.execPath, "--test", "--test-reporter=spec", "test/native-job.test.mjs", "test/native-vm-image.test.mjs"]],
  ];

  try {
    for (const [name, command] of steps) {
      const started = performance.now();
      let detail;
      let output = "";
      let passed = false;
      try {
        const [bin, ...args] = await command();
        const path = join(work, name + ".log");
        const fd = openSync(path, "w");
        let child;
        try {
          child = spawnSync(bin, args, { cwd: root, env, stdio: ["ignore", fd, fd] });
        } finally {
          closeSync(fd);
        }
        output = readFileSync(path, "utf8");
        const skips = gateSkips(output, capabilities);
        if (name === "filesystem" && args.includes("--node-only")) {
          skips.push({ reason: "needs Chromium", allowed: gateAllowsSkip("needs Chromium", capabilities) });
        }
        const unexpected = [...new Set(skips.filter(skip => !skip.allowed).map(skip => skip.reason))];
        passed = child.status === 0 && unexpected.length === 0;
        if (child.status !== 0) detail = child.error?.message ?? `command exited with ${child.signal ?? child.status}`;
        else if (unexpected.length) {
          detail = `unexpected skips: ${unexpected.join(", ")}`;
          if (unexpected.includes("needs Chromium")) detail += ". This host launches Chromium, so a step that cannot find it has the wrong environment";
        }
        else if (skips.length) detail = `${skips.length} named skips: ${[...new Set(skips.map(skip => skip.reason))].join(", ")}`;
        else detail = "completed";
      } catch (error) {
        detail = error.message;
      }

      const elapsed = ((performance.now() - started) / 1000).toFixed(2);
      console.log(`${name} ${passed ? "PASS" : "FAIL"} ${elapsed}s ${detail}`);
      if (!passed) {
        process.exitCode = 1;
        if (output) console.error(gateFailureReport(output));
        if (name === "build") break;
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
