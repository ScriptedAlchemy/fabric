import { constants } from "node:fs";
import { link, lstat, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { untilAbort } from "@fabric/client/abort";
import { providerIdentity } from "@fabric/client/discovery-registry";
import { parsePins } from "@fabric/client/release/cache";
import type { ReleasePin } from "@fabric/client/release/cache";
import { ReleaseRefused } from "@fabric/client/release/refusal";
import { fabricHome } from "@fabric/provider/provider-identity";
import { bindingSource, generatedHeader } from "./bindgen-source.ts";
import { discoverMembership } from "./enrollment.ts";
import { providerManifest } from "./remote-origin.ts";
import { advertisedRelease, readyProviders } from "./sdk-capabilities.ts";
import { parseTaskPin } from "./task-command.ts";
import { UsageError } from "./usage.ts";

async function bindings(home: string, pin: ReleasePin | undefined, signal: AbortSignal) {
  const membership = await untilAbort(() => discoverMembership(home), signal);
  const providers = readyProviders(membership);
  const aliases = new Map<string, number>();
  for (const view of membership.registry.list()) {
    const { id, name } = providerIdentity(view);
    for (const alias of new Set([id, name])) aliases.set(alias, (aliases.get(alias) ?? 0) + 1);
  }
  const providerNames = providers.map(provider => provider.name).filter(name => aliases.get(name) === 1).sort();
  const workspaceNames = [...membership.registry.owners()].flatMap(([name, owner]) => owner.ok ? [name] : []).sort();

  if (!pin) return bindingSource({ providerNames, workspaceNames });
  const releases = providers.flatMap(provider => {
    const release = advertisedRelease(provider, pin);
    return release === undefined ? [] : [{ provider, release }];
  });
  const origin = releases[0];
  if (!origin) throw new ReleaseRefused("untrusted-publisher", {
    message: "No ready enrolled provider advertises the supplied release pin.",
  });
  const manifest = await providerManifest(membership, origin.provider.id, home, pin, signal);
  if (releases.some(({ release }) => !isDeepStrictEqual(release.capabilities, manifest.capabilities))) {
    throw new ReleaseRefused("invalid-manifest", { message: "Advertised capabilities differ from the pinned manifest." });
  }
  return bindingSource({ providerNames, workspaceNames, pin, capabilities: manifest.capabilities });
}

async function generatedFile(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (error?.code === "ENOENT") return;
    if (error?.code === "ELOOP") throw new Error(`Binding output is a symbolic link: ${path}`);
    throw error;
  });
  if (!file) return;
  await using handle = file;
  const info = await handle.stat({ bigint: true });
  if (!info.isFile()) throw new Error(`Binding output is not a regular file: ${path}`);
  const header = Buffer.alloc(Buffer.byteLength(generatedHeader));
  await handle.read(header, 0, header.length, 0);
  if (header.toString() !== generatedHeader) throw new Error(`Binding output belongs to another file: ${path}`);
  return { info, bytes: await handle.readFile() };
}

async function publish(path: string, source: string, check: boolean, signal: AbortSignal) {
  const existing = await generatedFile(path);
  const bytes = Buffer.from(source);
  if (existing?.bytes.equals(bytes)) return;
  if (check) throw new Error(`Bindings are ${existing ? "stale" : "missing"}: ${path}. Rerun fabric bindgen without --check.`);

  signal.throwIfAborted();
  const temp = await mkdtemp(join(dirname(path), ".fabric-bindgen-"));
  try {
    const output = join(temp, "bindings.ts");
    await writeFile(output, bytes, { mode: existing ? Number(existing.info.mode & 0o777n) : 0o644, signal });
    signal.throwIfAborted();
    if (!existing) {
      await link(output, path);
    } else {
      const current = await lstat(path, { bigint: true });
      const { info } = existing;
      if (current.dev !== info.dev || current.ino !== info.ino || current.ctimeNs !== info.ctimeNs) {
        throw new Error(`Binding output changed during generation: ${path}`);
      }
      await rename(output, path);
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function bindgenCommand(args: string[], signal: AbortSignal, home = fabricHome()) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    pin: { type: "string" }, out: { type: "string", default: "fabric.generated.ts" }, check: { type: "boolean" },
  } });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw new UsageError(`Supply --${token.name} only once.`);
    seen.add(token.name);
  }
  if (!values.out) throw new UsageError("Supply an output file with --out.");
  const [pin] = values.pin === undefined ? [] : parsePins([parseTaskPin(values.pin)]);
  const source = await bindings(home, pin, signal);
  signal.throwIfAborted();
  await publish(resolve(values.out), source, values.check === true, signal);
  return 0;
}
