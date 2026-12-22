import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeJsonText } from "@fabric/contract";
import type { ContainerImageReceipt, GuestArchitecture, GuestImageRoot } from "@fabric/contract";
import type { ContainerPlatform } from "@fabric/guest/root-image";
import { isRecord } from "@fabric/contract/wire";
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
