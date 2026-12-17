import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { parseArtifactTask, parsePublishedReleases } from "@fabric/contract";
import type { ArtifactCapability } from "@fabric/contract";
import { field } from "@fabric/contract/wire";
import { sha256 } from "@fabric/client/release/bytes";
import { sealRelease } from "@fabric/client/release/seal";
import { fabricHome, privateDirectory, providerIdentity } from "@fabric/provider/provider-identity";
import { stagingDirectory } from "./staging.ts";
import { fabricDeclarations } from "./fabric-file.ts";
import { compileTasks } from "./task-compiler.ts";
import { validateTask } from "./remote-task.ts";
import { UsageError } from "./usage.ts";

const load = createRequire(import.meta.url);
declare const __FABRIC_WASI_LOCK__: { packages: { "": { dependencies: Record<string, string> } } };

async function publishDirectory(stage: string, directory: string) {
  try {
    await rename(stage, directory);
    return true;
  } catch (error) {
    if (!["EEXIST", "ENOTEMPTY"].includes(String(field(error, "code")))) throw error;
    return false;
  }
}

async function portableBinding(home: string, signal: AbortSignal) {
  const lock = JSON.stringify(__FABRIC_WASI_LOCK__);
  const root = join(home, "compilers");
  await privateDirectory(root);
  const directory = join(root, sha256(Buffer.from(lock)));
  const binding = join(directory, "node_modules", "@rspack", "binding-wasm32-wasi");
  if (!existsSync(directory)) {
    const stage = await mkdtemp(join(root, ".install-"));
    try {
      await writeFile(join(stage, "package.json"), JSON.stringify(__FABRIC_WASI_LOCK__.packages[""]));
      await writeFile(join(stage, "package-lock.json"), lock);
      await promisify(execFile)("npm", ["ci", "--cpu=wasm32", "--ignore-scripts", "--no-fund", "--no-audit"], { cwd: stage, signal });
      await publishDirectory(stage, directory);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }
  return load.resolve(binding);
}

async function compile(entries: Record<string, string>, stage: string, home: string, wasm: boolean, signal: AbortSignal) {
  if (!wasm) {
    try {
      const rspack = createRequire(load.resolve("@rspack/core"));
      rspack("@rspack/binding");
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("Cannot find native binding")) throw error;
      wasm = true;
    }
  }
  if (!wasm) {
    await compileTasks(entries, stage);
    return "native";
  }
  const url = pathToFileURL(await portableBinding(home, signal)).href;
  let used = false;
  const hook = registerHooks({
    resolve(id, context, next) {
      if (id !== "@rspack/binding") return next(id, context);
      used = true;
      return { url, shortCircuit: true };
    },
  });
  try {
    await compileTasks(entries, stage);
    if (!used) throw new Error("Rspack did not use the portable binding.");
    return "wasm";
  } finally {
    hook.deregister();
  }
}

async function declaration(file: string) {
  if (!/\.(?:ts|m?js)$/.test(file)) throw new UsageError("Use a .ts, .js or .mjs task file.");
  const source = await readFile(file, "utf8");
  const { task, run } = fabricDeclarations(file, source);
  if (!task) throw new UsageError(`${file}: export const task with a name and static fields to publish a command.`);
  const { name, ...fields } = task;
  if (typeof name !== "string" || !/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(name)) {
    throw new UsageError(`${file}: task needs a valid name, such as repo.test.`);
  }
  if (!run) throw new UsageError(`${file}: export a run(args) function that returns an array of command arguments.`);
  const parsed = parseArtifactTask(fields);
  if (!parsed.ok) throw new UsageError(`${file}: ${parsed.error.path} ${parsed.error.message}`);
  validateTask(parsed.value);
  return { name, task: parsed.value, source };
}

export async function buildTasks(args: string[], signal: AbortSignal) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { wasm: { type: "boolean" }, json: { type: "boolean" } } });
  const built = await buildTaskRelease(positionals, fabricHome(), !!values.wasm, signal);
  const { tasks, compiler, directory, pin } = built;
  console.log(values.json ? JSON.stringify(built)
    : `Built ${tasks.join(", ")} with Rspack (${compiler}).\nProvider option: --publish-release ${JSON.stringify(directory)}\nConsumer: export FABRIC_PIN=${pin}`);
  return 0;
}

export async function buildTaskRelease(positionals: string[], home: string, wasm: boolean, signal: AbortSignal) {
  const capabilities: Record<string, ArtifactCapability> = Object.create(null);
  const entries: Record<string, string> = {};
  const sources = new Map<string, string>();
  for (const input of positionals.length ? positionals : ["fabric.ts"]) {
    const file = await realpath(resolve(input));
    const { name, task, source } = await declaration(file);
    if (capabilities[name]) throw new UsageError(`Duplicate task name ${name}.`);
    const expose = "./" + name;
    capabilities[name] = { expose, contract: 1, task };
    entries[expose] = file;
    sources.set(file, source);
  }
  const { id: publisher } = await providerIdentity(home);
  const stage = await mkdtemp(join(await stagingDirectory(home, "releases"), "build-"));
  try {
    const compiler = await compile(entries, stage, home, wasm, signal);
    signal.throwIfAborted();
    for (const [file, source] of sources) {
      if (source !== await readFile(file, "utf8")) throw new Error(`Task changed during the build: ${file}`);
    }
    const { digest: artifactManifest, manifest } = await sealRelease(stage, { publisher, capabilities, kernels: [] });
    const advertised = parsePublishedReleases([{ publisher, artifactManifest, capabilities }]);
    if (!advertised.ok) throw new UsageError(advertised.error.message);
    const root = join(home, "releases");
    await privateDirectory(root);
    const directory = join(root, artifactManifest);
    if (!await publishDirectory(stage, directory)) {
      for (const file of [...manifest.files, { path: "artifact-manifest.json", sha256: artifactManifest }]) {
        if (sha256(await readFile(join(directory, file.path))) !== file.sha256) {
          throw new Error(`Existing release differs from its digest at ${join(directory, file.path)}`);
        }
      }
    }
    const pin = publisher + "@" + artifactManifest;
    const tasks = Object.keys(capabilities);
    return { directory, publisher, artifactManifest, pin, tasks, compiler };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
