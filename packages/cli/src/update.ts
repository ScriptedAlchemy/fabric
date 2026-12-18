import { execFile, spawn, type SpawnOptions } from "node:child_process";
import { link, lstat, mkdir, readFile, readdir, realpath, rename, rm, symlink } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { UsageError } from "./usage.ts";

const managedEntries = new Set(["app", "fabric", "node", "release", "runtime", "native-vm"]);
const runFile = promisify(execFile);

type Layout = { prefix: string; installDir: string; bin: string; native: boolean };

export async function updateCommand(args: string[], signal: AbortSignal) {
  const { values: { preview } } = parseArgs({ args, options: { preview: { type: "string", multiple: true } } });
  const commit = preview?.[0];
  if (preview?.length !== 1 || !commit || !/^[a-f0-9]{40}$/.test(commit)) {
    throw new UsageError("Use fabric update --preview COMMIT with a full 40-character commit SHA.");
  }
  const modulePath = fileURLToPath(import.meta.url);
  const layout = await managedLayout(modulePath);
  const staging = join(layout.prefix, "lib", ".fabric-update");
  await mkdir(staging, { mode: 0o700 }).catch(error => {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`Another or interrupted update owns ${staging}. Check it before retrying.`);
  });
  try {
    const installer = join(layout.installDir, "app/node_modules/@fabric/cli/install.sh");
    const stagedPrefix = join(staging, "prefix");
    const env: NodeJS.ProcessEnv = { ...process.env, FABRIC_INSTALL_PREFIX: stagedPrefix };
    delete env.FABRIC_NATIVE_IMAGE_DIR;
    delete env.FABRIC_RELEASE_DIR;
    await run("sh", [installer, "--preview", commit, ...(layout.native ? ["--native"] : [])], signal, { env, stdio: ["ignore", 2, 2] });

    const staged = join(stagedPrefix, "lib", "fabric-cli");
    if (!(await readFile(join(staged, "fabric"))).equals(await readFile(join(layout.installDir, "fabric")))) {
      throw new Error(`The launcher ${layout.bin} differs from the one in ${commit}. Install that preview into a new prefix instead.`);
    }
    if (layout.native) {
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
    const current = await managedLayout(modulePath);
    if (current.dev !== layout.dev || current.ino !== layout.ino || current.native !== layout.native) {
      throw new Error("The installation changed during the update.");
    }
    await link(layout.bin, join(staged, ".fabric-launcher"));
    await rename(join(staged, ".fabric-launcher"), join(staged, "fabric"));


    const stagedInfo = await lstat(staged);
    const published = async () => {
      const info = await lstat(layout.installDir);
      return info.ino === stagedInfo.ino && info.dev === stagedInfo.dev;
    };
    await exchange(staged, layout.installDir, published, signal);
    if (!(await published())) throw new Error(`Could not swap in the new installation at ${layout.installDir}. The previous installation is unchanged.`);
    process.stdout.write(`Updated ${layout.bin} to ${commit}. Restart any provider using this installation when it is idle.\n`);
    return 0;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function managedLayout(modulePath: string) {
  const module = await realpath(modulePath);
  const marker = `${sep}app${sep}node_modules${sep}@fabric${sep}cli${sep}`;
  const at = module.lastIndexOf(marker);
  const installDir = at < 0 ? "" : module.slice(0, at);
  if (!installDir || basename(installDir) !== "fabric-cli" || basename(dirname(installDir)) !== "lib") {
    throw new Error(`fabric update replaces only an installation made by install.sh. This command runs from ${module}.`);
  }
  const prefix = dirname(dirname(installDir));
  const layout = { prefix, installDir, bin: join(prefix, "bin", "fabric"), native: false };
  const info = await lstat(installDir);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new Error(`${installDir} is not a directory you own.`);
  const entries = await readdir(installDir);
  const unexpected = entries.filter(entry => !managedEntries.has(entry));
  if (unexpected.length || !entries.includes("app") || !entries.includes("runtime")) {
    throw new Error(`${installDir} does not match an installation made by install.sh${unexpected.length ? `. Unexpected: ${unexpected.join(", ")}` : ""}.`);
  }
  await requireLauncher(layout);
  return { ...layout, dev: info.dev, ino: info.ino, native: entries.includes("native-vm") };
}

async function requireLauncher({ installDir, bin }: Layout) {
  const [command, launcher] = await Promise.all([lstat(bin), lstat(join(installDir, "fabric"))]).catch(() => []);
  if (!command?.isFile() || !launcher?.isFile() || command.ino !== launcher.ino || command.dev !== launcher.dev) {
    throw new Error(`${bin} is not the launcher of ${installDir}. Update only an installation made by install.sh.`);
  }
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
    child.on("error", error => { failure ??= error; });
    child.on("close", (code, killed) => {
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code === 0) resolve();
      else reject(new Error(`${command} ${args.slice(0, 2).join(" ")} failed with ${code ?? killed}.`));
    });
  });
}
