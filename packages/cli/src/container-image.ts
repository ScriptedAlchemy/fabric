import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readlink, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { decodeJsonText, guestArchitecture, guestPlatform, parseGuestPlatform } from "@fabric/contract";
import type { ContainerImageReceipt, GuestArchitecture, GuestImageRoot } from "@fabric/contract";
import type { ContainerPlatform } from "@fabric/guest/root-image";
import { field, isRecord } from "@fabric/contract/wire";
import { fabricHome } from "@fabric/provider/provider-identity";
import { stagingDirectory } from "./staging.ts";
import type { Command } from "./local.ts";

function docker(args: string[], signal?: AbortSignal, output?: FileHandle): Promise<string> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { detached: true, signal, stdio: ["ignore", output?.fd ?? "pipe", "pipe"] });
    let stdout = "", stderr = "";
    let failure: Error | undefined;
    child.stdout?.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr!.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-32_768); });
    child.on("error", error => { failure = error; });
    child.once("close", code => {
      if (signal?.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code !== 0) reject(new Error(stderr.trim() || `Docker exited with status ${code}.`));
      else resolve(stdout);
    });
  });
}

function strings(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || !value.every(entry => typeof entry === "string" && !entry.includes("\0"))) {
    throw new Error("Docker returned an invalid image configuration.");
  }
  return value;
}

function imageDescription(output: string) {
  const decoded = decodeJsonText(output);
  const value: unknown = decoded.ok && Array.isArray(decoded.value) ? decoded.value[0] : undefined;
  if (!isRecord(value) || !isRecord(value.Config) || typeof value.Id !== "string" || !/^sha256:[a-f0-9]{64}$/.test(value.Id)) {
    throw new Error("Docker returned an invalid image description.");
  }
  return { Id: value.Id, Config: value.Config, platform: `${String(value.Os)}/${String(value.Architecture)}` };
}

/** Describe a Docker image for one platform, pulling that platform when the image is missing. */
export async function inspectContainerImage(reference: string, platform: ContainerPlatform, signal: AbortSignal) {
  const inspect = (...flags: string[]) => docker(["image", "inspect", ...flags, "--", reference], signal);
  const output = await inspect().catch(async error => {
    signal.throwIfAborted();
    try {
      await docker(["info", "--format", "{{.OSType}}"], signal);
    } catch (cause) {
      signal.throwIfAborted();
      throw new Error("--image needs Docker and a reachable daemon. Use --root with a prepared uncompressed tar instead.", { cause });
    }
    if (!/no such (image|object)/i.test(error instanceof Error ? error.message : "")) throw error;
    await docker(["pull", "--platform", platform, "--", reference], signal);
    return inspect();
  });
  const matches = (description: ReturnType<typeof imageDescription>) => description.platform === platform;
  let value = imageDescription(output);
  if (!matches(value)) {
    // Docker's containerd image store keeps several platforms of one image and describes the host's unless asked.
    const other = await inspect("--platform", platform).then(imageDescription, () => {
      signal.throwIfAborted();
      return undefined;
    });
    if (!other || !matches(other)) {
      throw new Error(`Docker image ${reference} is ${value.platform}, and this run needs ${platform}. ` +
        `Pull that platform with docker pull --platform ${platform} ${reference}.`);
    }
    value = other;
  }
  const { Entrypoint, Cmd, Env, User, WorkingDir } = value.Config;
  const env = Object.fromEntries(strings(Env).map(entry => {
    const equals = entry.indexOf("=");
    if (equals < 1) throw new Error("Docker returned an invalid image environment variable.");
    return [entry.slice(0, equals), entry.slice(equals + 1)];
  }));
  const [file, ...args] = [...strings(Entrypoint), ...strings(Cmd)];
  const command: Command | undefined = file ? [file, ...args] : undefined;
  if (User != null && (typeof User !== "string" || User.includes("\0")) ||
      WorkingDir != null && (typeof WorkingDir !== "string" || WorkingDir !== "" && !WorkingDir.startsWith("/") || WorkingDir.includes("\0"))) {
    throw new Error("Docker returned an invalid image configuration.");
  }
  const identity: ContainerImageReceipt["identity"] = `sha256:${value.Id.slice(7)}`;
  return { reference, identity, platform, command, env, user: User || undefined, cwd: WorkingDir || undefined };
}

/**
 * The defaults of an image that its provider will fetch. Reads only the manifest and configuration, without Docker,
 * and keeps them in FABRIC_HOME/image-documents by digest, so a repeat asks the registry for nothing.
 */
export async function describeRegistryImage(image: GuestImageRoot, reference: string, architecture: GuestArchitecture, signal: AbortSignal, home: string) {
  const { openRegistryImage } = await import("@fabric/provider/image-registry");
  const directory = join(home, "image-documents");
  const { platform, command: [file, ...args], env, user, cwd } = await openRegistryImage(image, { signal, documents: {
    load: digest => readFile(join(directory, digest)).catch(() => undefined),
    // The copy only saves a later request, so a home that cannot hold it costs nothing but that request.
    async save(digest, bytes) {
      const partial = join(directory, `.${randomUUID()}.partial`);
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(partial, bytes, { flag: "wx", mode: 0o600 });
        await rename(partial, join(directory, digest));
      } catch { await rm(partial, { force: true }).catch(() => {}); }
    },
  } }).read(architecture);
  const command: Command | undefined = file ? [file, ...args] : undefined;
  return { reference, identity: `sha256:${image.sha256}` as const, platform, command, env: { ...env }, user, cwd };
}

export type ContainerImage = Awaited<ReturnType<typeof inspectContainerImage>>;

async function withContainer<T>(image: ContainerImageReceipt, signal: AbortSignal, use: (name: string) => Promise<T>) {
  const name = `fabric-image-${randomUUID()}`;
  signal.throwIfAborted();
  try {
    // Let create settle before cleanup even on interrupt. The daemon may already have allocated the name.
    await docker(["create", "--platform", image.platform, "--name", name, "--entrypoint", "/bin/true", image.identity]);
    signal.throwIfAborted();
    return await use(name);
  } finally {
    await docker(["rm", "--force", "--volumes", name]).catch(error => {
      if (!/no such container/i.test(error instanceof Error ? error.message : "")) throw error;
    });
  }
}

export function containerExporter(image: ContainerImage, signal: AbortSignal) {
  return async (archive: string, file: FileHandle) => {
    // Export directly into the inode recorded for crash recovery. Docker never reopens or replaces the path.
    await withContainer(image, signal, name => docker(["export", name], signal, file));
    const { normalizeContainerArchive } = await import("@fabric/guest/root-image");
    await normalizeContainerArchive(archive, image.cwd, signal, file);
  };
}

/**
 * The image's exported filesystem for its platform, kept in FABRIC_HOME/image-archives by image ID and platform. A
 * later run of the same image exports and reads nothing. Hold the result until the fleet has finished with it.
 */
export async function prepareImageArchive(image: ContainerImage, signal: AbortSignal, home: string) {
  const { prepareContainerArchive } = await import("@fabric/guest/root-image");
  return prepareContainerArchive(image.identity, image.platform, image.reference, containerExporter(image, signal),
    { cacheDir: join(home, "image-archives"), signal });
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  user?: string;
  stdin?: string | Uint8Array;
  /** Resolve with the exit status of a command that fails, instead of rejecting with ImageSetupError. */
  allowFailure?: boolean;
}

export interface ExecResult { exitCode: number; stdout: string; stderr: string }

export class ImageSetupError extends Error {
  readonly argv: string[];
  readonly exitCode: number | null;
  readonly stderr: string;
  constructor(message: string, argv: string[], exitCode: number | null, stderr: string) {
    super(message);
    this.name = "ImageSetupError";
    this.argv = argv;
    this.exitCode = exitCode;
    this.stderr = stderr;
  }
}

export interface ImageSetup {
  readonly signal: AbortSignal;
  /** Where each declared input is inside the build container. It is deleted before the archive is saved. */
  readonly inputs: Readonly<Record<string, string>>;
  /** Run one program as root, or as options.user. The argv is passed as given and never through a shell. */
  exec(argv: readonly string[], options?: ExecOptions): Promise<ExecResult>;
  /** Install packages with the base image's package manager, as root, and drop its package lists. */
  install(...packages: string[]): Promise<void>;
}

export interface ImageRecipe {
  /** Any reference Docker can pull, such as ghcr.io/actions/actions-runner:2.321.0. A GitHub-hosted VM label is not one. */
  from: string;
  /** The image's platform. The default is this host's. */
  platform?: ContainerPlatform;
  /** Directories whose Git-tracked files are copied to /fabric/inputs/NAME during setup and removed before the save. */
  inputs?: Record<string, string>;
  setup?(image: ImageSetup): Promise<void> | void;
}

export interface BuildImageOptions {
  /** Where the tar is saved. It exists only after setup and the export succeed. */
  out: string;
  signal?: AbortSignal;
  home?: string;
  /** Replace an existing file at out. */
  replace?: boolean;
  /** Resolves relative input paths. The default is the current directory. */
  directory?: string;
  /** Receives the output of setup commands as it arrives. */
  onOutput?(chunk: Uint8Array, stream: "stdout" | "stderr"): void;
}

export interface BuiltImage {
  archive: string;
  sha256: string;
  bytes: number;
  platform: ContainerPlatform;
  base: { reference: string; identity: `sha256:${string}` };
  /** The base image's configuration. The saved tar holds only files, so pass these to `fabric run --root`. */
  user?: string;
  cwd?: string;
  env: Record<string, string>;
  command?: string[];
}

interface Finished { code: number | null; stdout: string; stderr: string }

const outputLimit = 1 << 20;

/** Run Docker to its end. A non-zero status is the caller's to judge. */
function dockerRun(args: string[], signal: AbortSignal, io: { stdin?: string | Uint8Array; onOutput?: BuildImageOptions["onOutput"] } = {}): Promise<Finished> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { detached: true, signal, stdio: [io.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const chunks: Record<"stdout" | "stderr", Buffer[]> = { stdout: [], stderr: [] };
    const sizes = { stdout: 0, stderr: 0 };
    let failure: Error | undefined;
    for (const stream of ["stdout", "stderr"] as const) {
      child[stream]!.on("data", (chunk: Buffer) => {
        io.onOutput?.(chunk, stream);
        chunks[stream].push(chunk);
        sizes[stream] += chunk.length;
        while (sizes[stream] > outputLimit && chunks[stream].length > 1) sizes[stream] -= chunks[stream].shift()!.length;
      });
    }
    child.stdin?.on("error", () => {}).end(io.stdin);
    child.on("error", error => { failure = error; });
    child.once("close", code => {
      if (signal.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else resolve({ code, stdout: Buffer.concat(chunks.stdout).toString("utf8"), stderr: Buffer.concat(chunks.stderr).toString("utf8") });
    });
  });
}

const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const noNul = (value: string) => !value.includes("\0");

function argvOf(argv: readonly string[]) {
  if (!Array.isArray(argv) || !argv.length || !argv.every(arg => typeof arg === "string" && noNul(arg)) || !argv[0]) {
    throw new TypeError("Provide an executable and string arguments without NUL characters, as an array.");
  }
  return [...argv];
}

function execFlags(options: ExecOptions) {
  const { cwd, env = {}, user = "0", stdin } = options;
  if (typeof user !== "string" || !user || !noNul(user) || user.startsWith("-")) throw new TypeError("Provide a user name or ID.");
  if (cwd !== undefined && (typeof cwd !== "string" || !cwd.startsWith("/") || !noNul(cwd))) throw new TypeError("Provide an absolute cwd.");
  if (stdin !== undefined && typeof stdin !== "string" && !(stdin instanceof Uint8Array)) throw new TypeError("Provide stdin as text or bytes.");
  return [...(stdin === undefined ? [] : ["--interactive"]), "--user", user, ...(cwd === undefined ? [] : ["--workdir", cwd]),
    ...Object.entries(env).flatMap(([key, value]) => {
      if (!envName.test(key) || typeof value !== "string" || !noNul(value)) throw new TypeError(`Invalid environment variable ${JSON.stringify(key)}.`);
      return ["--env", `${key}=${value}`];
    })];
}

const packageName = /^[A-Za-z0-9][A-Za-z0-9+._:=~-]*$/;
const probePackageManager = ["sh", "-c", "for m in apt-get apk dnf microdnf yum zypper; do if command -v $m >/dev/null 2>&1; then echo $m; exit 0; fi; done; exit 1"];

function installCommands(manager: string, packages: string[]): string[][] {
  switch (manager) {
    case "apt-get": return [["apt-get", "update"], ["apt-get", "install", "-y", "--no-install-recommends", ...packages],
      ["sh", "-c", "rm -rf /var/lib/apt/lists/*"]];
    case "apk": return [["apk", "add", "--no-cache", ...packages]];
    case "dnf": return [["dnf", "install", "-y", ...packages], ["dnf", "clean", "all"]];
    case "microdnf": return [["microdnf", "install", "-y", "--setopt=install_weak_deps=0", ...packages], ["microdnf", "clean", "all"]];
    case "yum": return [["yum", "install", "-y", ...packages], ["yum", "clean", "all"]];
    default: return [["zypper", "--non-interactive", "install", "--no-recommends", ...packages], ["zypper", "clean", "--all"]];
  }
}

const inputRoot = "/fabric";

function trackedEnvironment() {
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith("GIT_")) env[name] = value;
  return env;
}

/** Copy the files Git tracks under a directory, with their modes, and nothing else. */
async function stageTrackedFiles(source: string, destination: string, signal: AbortSignal) {
  const listing = await new Promise<Buffer>((resolve, reject) => {
    execFile("git", ["-C", source, "ls-files", "-z", "--", "."], { env: trackedEnvironment(), encoding: "buffer", maxBuffer: 256 << 20, signal },
      (error, stdout, stderr) => error ? reject(new Error(`Input ${source} must be a directory inside a Git work tree: ${stderr.toString().trim() || error.message}`)) : resolve(stdout));
  });
  for (const name of listing.toString("utf8").split("\0").filter(Boolean)) {
    signal.throwIfAborted();
    if (isAbsolute(name) || name.split("/").includes("..")) throw new Error(`Git listed an unexpected path ${JSON.stringify(name)}.`);
    const from = join(source, name), to = join(destination, name);
    const info = await lstat(from).catch(() => undefined);
    if (!info) throw new Error(`Git tracks ${from}, which is missing. Restore it or commit its removal.`);
    await mkdir(dirname(to), { recursive: true });
    if (info.isSymbolicLink()) await symlink(await readlink(from), to);
    else if (info.isFile()) await copyFile(from, to);
    // A tracked directory entry is a submodule. Its files are not tracked here.
  }
}

async function digestFile(path: string) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { sha256: hash.digest("hex"), bytes };
}

function checkRecipe(recipe: ImageRecipe) {
  if (!recipe || typeof recipe !== "object" || typeof recipe.from !== "string" || !recipe.from || !noNul(recipe.from) || recipe.from.startsWith("-")) {
    throw new TypeError("An image recipe needs from: a container image reference such as ghcr.io/actions/actions-runner:latest.");
  }
  if (recipe.setup !== undefined && typeof recipe.setup !== "function") throw new TypeError("An image recipe's setup must be a function.");
  const inputs = recipe.inputs ?? {};
  if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) throw new TypeError("An image recipe's inputs map names to directories.");
  for (const [name, path] of Object.entries(inputs)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || typeof path !== "string" || !path || !noNul(path)) {
      throw new TypeError(`Invalid image input ${JSON.stringify(name)}. Use a simple name and a directory path.`);
    }
  }
  if (recipe.platform !== undefined && !parseGuestPlatform(recipe.platform).ok) {
    throw new TypeError("An image recipe's platform needs linux/ARCH, such as linux/arm64 or linux/amd64.");
  }
  return inputs;
}

/** Publish without replacing unless asked. link fails if the name appeared since the first check. */
async function publish(partial: string, out: string, replace: boolean) {
  if (replace) {
    await rename(partial, out);
    return;
  }
  try {
    await link(partial, out);
  } catch (error) {
    if (field(error, "code") === "EEXIST") throw new Error(`${out} already exists. Use --replace or choose another --out.`, { cause: error });
    throw error;
  }
  await unlink(partial);
}

async function refuseExisting(out: string, replace: boolean) {
  const existing = await lstat(out).catch(error => {
    if (field(error, "code") === "ENOENT") return undefined;
    throw error;
  });
  if (existing && (!replace || !existing.isFile())) {
    throw new Error(existing.isFile() ? `${out} already exists. Use --replace or choose another --out.` : `${out} exists and is not a file.`);
  }
  const parent = await stat(dirname(out)).catch(() => undefined);
  if (!parent?.isDirectory()) throw new Error(`The directory for ${out} does not exist.`);
}

/**
 * Build a root tar from any container image with a JavaScript setup hook, using Docker and no Dockerfile.
 * Nothing exists at options.out unless setup and the export succeed. A failed or cancelled build removes its
 * container, staging and partial file.
 */
export async function buildImage(recipe: ImageRecipe, options: BuildImageOptions): Promise<BuiltImage> {
  const declared = checkRecipe(recipe);
  const signal = options.signal ?? new AbortController().signal;
  const out = resolve(options.out), replace = options.replace === true;
  const platform = recipe.platform ?? guestPlatform(guestArchitecture(process.arch));
  signal.throwIfAborted();
  await refuseExisting(out, replace);
  const sources = Object.entries(declared).map(([name, path]) => [name, resolve(options.directory ?? ".", path)] as const);
  const image = await inspectContainerImage(recipe.from, platform, signal);
  const home = resolve(options.home ?? fabricHome());
  const stage = await mkdtemp(join(await stagingDirectory(home, "image-build"), "build-"));
  const name = `fabric-image-build-${randomUUID()}`;
  const partial = join(dirname(out), `.${basename(out)}.${randomUUID().slice(0, 8)}.partial`);
  const exec = (argv: readonly string[], io: ExecOptions = {}): Promise<ExecResult> => {
    const command = argvOf(argv);
    return dockerRun(["exec", ...execFlags(io), name, ...command], signal, { ...(io.stdin !== undefined && { stdin: io.stdin }), ...(options.onOutput && { onOutput: options.onOutput }) }).then(done => {
      const result = { exitCode: done.code ?? -1, stdout: done.stdout, stderr: done.stderr };
      if (done.code !== 0 && !io.allowFailure) {
        throw new ImageSetupError(`Setup command exited with status ${done.code}: ${command.join(" ")}\n${done.stderr.trim().slice(-2000)}`.trimEnd(),
          command, done.code, done.stderr);
      }
      return result;
    });
  };
  let failure: { error: unknown } | undefined;
  try {
    await docker(["run", "--detach", "--platform", platform, "--name", name, "--label", "fabric.image-build=1", "--user", "0",
      "--entrypoint", "/bin/sh", image.identity, "-c", "while :; do sleep 3600; done"], signal);
    const guestInputs: Record<string, string> = {};
    for (const [input, source] of sources) {
      const staged = join(stage, "inputs", input);
      await mkdir(staged, { recursive: true });
      await stageTrackedFiles(source, staged, signal);
      guestInputs[input] = `${inputRoot}/inputs/${input}`;
      await exec(["mkdir", "-p", guestInputs[input]]);
      await docker(["cp", "--", `${staged}/.`, `${name}:${guestInputs[input]}`], signal);
    }
    const setup: ImageSetup = {
      signal, inputs: Object.freeze(guestInputs), exec,
      async install(...packages) {
        if (!packages.length || !packages.every(entry => typeof entry === "string" && packageName.test(entry))) {
          throw new TypeError("Provide package names made of letters, digits and + . _ : = ~ -, starting with a letter or digit.");
        }
        const manager = (await exec(probePackageManager, { allowFailure: true }));
        const found = manager.stdout.trim();
        if (manager.exitCode !== 0 || !found) {
          throw new ImageSetupError("The base image has no supported package manager (apt-get, apk, dnf, microdnf, yum or zypper). Use exec with explicit commands.",
            [...probePackageManager], manager.exitCode, manager.stderr);
        }
        for (const command of installCommands(found, packages)) await exec(command, { env: { DEBIAN_FRONTEND: "noninteractive" } });
      },
    };
    await recipe.setup?.(setup);
    signal.throwIfAborted();
    if (sources.length) await exec(["rm", "-rf", inputRoot]);
    await docker(["kill", name], signal);
    const file = await open(partial, "wx", 0o600);
    try {
      // Docker writes into the inode opened here, and nothing reopens the path.
      await docker(["export", name], signal, file);
      const { normalizeContainerArchive } = await import("@fabric/guest/root-image");
      await normalizeContainerArchive(partial, image.cwd, signal, file);
      await file.sync();
    } finally {
      await file.close();
    }
    signal.throwIfAborted();
  } catch (error) {
    failure = { error };
  }
  // Settle cleanup whatever happened. Docker may already have allocated the name when a run was interrupted.
  const removed = await docker(["rm", "--force", "--volumes", name]).then(() => undefined, (error: unknown) =>
    /no such container/i.test(error instanceof Error ? error.message : "") ? undefined : { error });
  await rm(stage, { recursive: true, force: true });
  const problem = failure ?? removed;
  if (problem) {
    await rm(partial, { force: true });
    throw problem.error;
  }
  try {
    const { sha256, bytes } = await digestFile(partial);
    signal.throwIfAborted();
    await publish(partial, out, replace);
    const { command, env, user, cwd } = image;
    return { archive: out, sha256, bytes, platform, base: { reference: image.reference, identity: image.identity }, env,
      ...(user && { user }), ...(cwd && { cwd }), ...(command && { command: [...command] }) };
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
}

/** Docker permits a named group. The native agent takes an explicit numeric GID. */
export async function imageUser(image: ContainerImageReceipt, user: string | undefined, signal: AbortSignal) {
  if (user === undefined) return user;
  const separator = user.indexOf(":");
  if (separator < 0) return user;
  const group = user.slice(separator + 1);
  if (!group || /^\d+$/.test(group)) return user;
  return withContainer(image, signal, async name => {
    const directory = await mkdtemp(join(tmpdir(), "fabric-image-group-"));
    try {
      const file = join(directory, "group");
      await docker(["cp", "--follow-link", `${name}:/etc/group`, file], signal);
      const gid = (await readFile(file, "utf8")).split("\n").map(line => line.split(":")).find(([entry]) => entry === group)?.[2];
      if (!gid || !/^\d+$/.test(gid)) throw new Error(`Docker image ${image.reference} has no group named ${group}.`);
      return `${user.slice(0, separator)}:${gid}`;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
}
