import { execFile, spawn, type SpawnOptions } from "node:child_process";
import { link, lstat, mkdir, readFile, realpath, rename, rm, symlink } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { managedInstall, type ManagedInstall } from "./managed-install.ts";
import { downloadSignedPreview } from "./preview-release.ts";
import { UsageError } from "./usage.ts";

const runFile = promisify(execFile);

const fullCommit = /^[a-f0-9]{40}$/;

export async function updateCommand(args: string[], signal: AbortSignal) {
  const { values: { preview } } = parseArgs({ args, options: { preview: { type: "string", multiple: true } } });
  const commit = preview?.[0];
  if (preview?.length !== 1 || !commit || !fullCommit.test(commit)) {
    throw new UsageError("Use fabric update --preview COMMIT with a full 40-character commit SHA.");
  }
  const install = await managedInstall(fileURLToPath(import.meta.url)).catch(error => {
    throw new Error(`fabric update replaces only an installation made by install.sh. ${error instanceof Error ? error.message : error}`);
  });
  const staging = await claimStaging(install);
  try {
    const staged = await stagePreview(install, staging, commit, signal, ["ignore", 2, 2]);
    await swapInstall(install, staged, signal);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  process.stdout.write(`Updated ${install.launcher} to ${commit}.\n`);
  if (process.platform !== "linux" && process.platform !== "darwin") {
    process.stdout.write("Restart any provider using this installation when it is idle.\n");
    return 0;
  }
  const { adoptManagedInstall } = await import("./service.ts");
  try {
    const adopted = await adoptManagedInstall(install);
    if (adopted === undefined) process.stdout.write("Restart any provider using this installation when it is idle.\n");
    else {
      if (adopted.replaced) process.stdout.write(`The Fabric service now runs ${install.installDir} instead of ${adopted.replaced.cli}.\n`);
      process.stdout.write("Run fabric service restart when its provider is idle to start the new version.\n");
    }
    return 0;
  } catch (error) {
    process.stderr.write(`fabric: The Fabric service still runs its previous installation. ${error instanceof Error ? error.message : error}\n`);
    return 1;
  }
}

/** The staging directory is the update lock for one installation prefix. */
export async function claimStaging(install: ManagedInstall) {
  const staging = join(install.prefix, "lib", ".fabric-update");
  await mkdir(staging, { mode: 0o700 }).catch(error => {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`Another or interrupted update owns ${staging}. Check it before retrying.`);
  });
  return staging;
}

/**
 * Downloads the preview for `commit`, checks it against CI's signed checksums and installs those files into
 * `staging` with install.sh, which checks all eight package versions, then gives it the installation's launcher
 * inode. Returns the staged installation directory.
 */
export async function stagePreview(install: ManagedInstall, staging: string, commit: string, signal: AbortSignal,
  stdio: SpawnOptions["stdio"], installer = join(install.installDir, "app/node_modules/@fabric/cli/install.sh")) {
  const release = await downloadSignedPreview(commit, staging, signal);
  const stagedPrefix = join(staging, "prefix");
  const env: NodeJS.ProcessEnv = { ...process.env, FABRIC_INSTALL_PREFIX: stagedPrefix, FABRIC_TRANSIENT_RELEASE: "1" };
  delete env.FABRIC_NATIVE_IMAGE_DIR;
  delete env.FABRIC_RELEASE_DIR;
  await run("sh", [installer, "--release", release, ...(install.native ? ["--native"] : [])], signal, { env, stdio });

  const staged = join(stagedPrefix, "lib", "fabric-cli");
  if (!(await readFile(join(staged, "fabric"))).equals(await readFile(join(install.installDir, "fabric")))) {
    throw new Error(`The launcher ${install.launcher} differs from the one in ${commit}. Install that preview into a new prefix instead.`);
  }
  if (install.native) {
    const image = join(staged, "native-vm");
    const target = await realpath(image);
    if (!target.startsWith(staged + sep) || !(await lstat(target)).isDirectory()) {
      throw new Error("The new native VM image must be inside the installation.");
    }
    if (target !== image) {
      await rm(image);
      await symlink(relative(staged, target), image);
    }
  }
  const current = await managedInstall(join(install.installDir, "app/node_modules/@fabric/cli/package.json")).catch(() => undefined);
  if (current?.dev !== install.dev || current.ino !== install.ino || current.native !== install.native) {
    throw new Error("The installation changed during the update.");
  }
  await link(install.launcher, join(staged, ".fabric-launcher"));
  await rename(join(staged, ".fabric-launcher"), join(staged, "fabric"));
  return staged;
}

/** Exchanges `staged` with the installation directory. Exchanging again restores the previous one. */
export async function swapInstall(install: ManagedInstall, staged: string, signal: AbortSignal) {
  const stagedInfo = await lstat(staged);
  const published = async () => {
    const info = await lstat(install.installDir);
    return info.ino === stagedInfo.ino && info.dev === stagedInfo.dev;
  };
  await exchange(staged, install.installDir, published, signal);
  if (!(await published())) throw new Error(`Could not swap in the new installation at ${install.installDir}. The previous installation is unchanged.`);
}

async function exchange(source: string, target: string, published: () => Promise<boolean>, signal: AbortSignal) {
  signal.throwIfAborted();
  if (process.platform === "darwin") {
    const script = `ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
function run([source, target]) { return $.renamex_np(source, target, 2); }`;
    await runFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, source, target]).catch(() => {});
    return;
  }
  await runFile("mv", ["--exchange", "--no-copy", "--no-target-directory", "--", source, target]).catch(() => {});
  if (await published()) return;
  signal.throwIfAborted();
  const python = `import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
sys.exit(0 if libc.renameat2(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 2) == 0 else 1)`;
  await runFile("/usr/bin/python3", ["-I", "-c", python, source, target]).catch(() => {});
}

function run(command: string, args: string[], signal: AbortSignal, options: SpawnOptions = { stdio: ["ignore", "inherit", "inherit"] }) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const child = spawn(command, args, { ...options, detached: true });
    const cancel = () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill(); }
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    let failure: unknown;
    // A piped stderr is echoed and its tail explains a failure.
    let tail = "";
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      process.stderr.write(chunk);
      tail = (tail + chunk).slice(-2048);
    });
    child.on("error", error => { failure ??= error; });
    child.on("close", (code, killed) => {
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code === 0) resolve();
      else reject(new Error(`${command} ${args.slice(0, 2).join(" ")} failed with ${code ?? killed}.${tail.trim() ? ` ${tail.trim()}` : ""}`));
    });
  });
}
