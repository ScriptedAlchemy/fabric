import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";

const managedEntries = new Set(["app", "fabric", "node", "release", "runtime", "native-vm"]);

/** An installation made by install.sh: `PREFIX/lib/fabric-cli`, run through the hard-linked launcher `PREFIX/bin/fabric`. */
export type ManagedInstall = {
  prefix: string;
  installDir: string;
  launcher: string;
  native: boolean;
  dev: number;
  ino: number;
};

/** The installation whose launcher is `launcher`, checked as one found from a module. */
export async function managedInstallAt(launcher: string): Promise<ManagedInstall> {
  if (basename(dirname(launcher)) !== "bin" || basename(launcher) !== "fabric") {
    throw new Error(`${launcher} is not the launcher of an installation made by install.sh.`);
  }
  const prefix = dirname(dirname(launcher));
  return checked(prefix, join(prefix, "lib", "fabric-cli"));
}

/** The installation that holds `modulePath`, or an error naming where this command runs from. */
export async function managedInstall(modulePath: string): Promise<ManagedInstall> {
  const module = await realpath(modulePath);
  const marker = `${sep}app${sep}node_modules${sep}@fabric${sep}cli${sep}`;
  const at = module.lastIndexOf(marker);
  const installDir = at < 0 ? "" : module.slice(0, at);
  if (!installDir || basename(installDir) !== "fabric-cli" || basename(dirname(installDir)) !== "lib") {
    throw new Error(`This command needs an installation made by install.sh. It runs from ${module}.`);
  }
  return checked(dirname(dirname(installDir)), installDir);
}

async function checked(prefix: string, installDir: string): Promise<ManagedInstall> {
  const launcher = join(prefix, "bin", "fabric");
  const info = await lstat(installDir).catch(() => undefined);
  if (!info?.isDirectory() || info.uid !== process.getuid?.()) throw new Error(`${installDir} is not a directory you own.`);
  const entries = await readdir(installDir);
  const unexpected = entries.filter(entry => !managedEntries.has(entry));
  if (unexpected.length || !entries.includes("app") || !entries.includes("runtime")) {
    throw new Error(`${installDir} does not match an installation made by install.sh${unexpected.length ? `. Unexpected: ${unexpected.join(", ")}` : ""}.`);
  }
  const [command, own] = await Promise.all([lstat(launcher), lstat(join(installDir, "fabric"))]).catch(() => []);
  if (!command?.isFile() || !own?.isFile() || command.ino !== own.ino || command.dev !== own.dev) {
    throw new Error(`${launcher} is not the launcher of ${installDir}. Use only an installation made by install.sh.`);
  }
  return { prefix, installDir, launcher, native: entries.includes("native-vm"), dev: info.dev, ino: info.ino };
}
