// The span a Node program imports from the Fabric remote. The agent ships beside the remote, in span/.
import { hash } from "node:crypto";
import { untilAbort } from "@fabric/client/abort";
import { readAsset, remoteBase } from "@fabric/guest/assets";
import { openSpan as openFleetSpan } from "../span-open.ts";
import type { OpenSpan, OpenSpanOptions } from "../span-open.ts";

export type { OpenSpan, OpenSpanOptions } from "../span-open.ts";
export type { SpanCommandResult, SpanRunOptions } from "@fabric/client/span-run";
export type { SpanMember, SpanMemberReceipt, SpanProcessRecord, SpanProvider, SpanReport } from "@fabric/client/span";

interface SpanAssetEntry { file: string; sha256: string; }

function assetEntry(manifest: unknown, name: string): SpanAssetEntry {
  const arm64 = manifest !== null && typeof manifest === "object" && "linux-arm64" in manifest
    ? (manifest as { "linux-arm64": unknown })["linux-arm64"] : undefined;
  const entry = arm64 !== null && typeof arm64 === "object" && name in arm64
    ? (arm64 as Record<string, unknown>)[name] : undefined;
  if (entry !== null && typeof entry === "object" && "file" in entry && typeof entry.file === "string" &&
      "sha256" in entry && typeof entry.sha256 === "string") {
    const file = entry.file as string;
    const sha256 = entry.sha256 as string;
    if (!file.includes("..") && /^[0-9a-f]{64}$/.test(sha256)) return { file, sha256 };
  }
  throw new Error(`The remote's span/manifest.json names no valid linux-arm64 ${name} asset.`);
}

async function loadAsset(manifest: unknown, name: string, label: string) {
  const entry = assetEntry(manifest, name);
  const bytes = await readAsset(`../span/${entry.file}`);
  if (hash("sha256", bytes) !== entry.sha256) {
    throw new Error(`The remote's ${label} does not match its manifest`);
  }
  return bytes;
}

async function loadAgent() {
  const manifest: unknown = JSON.parse(new TextDecoder().decode(await readAsset("../span/manifest.json")));
  // The member embeds the two C shims, but the manifest still publishes their
  // digests so an asset-cache or packaging mismatch fails before any member starts.
  await loadAsset(manifest, "span-stub", "Span stub");
  await loadAsset(manifest, "span-start", "Span start trampoline");
  return loadAsset(manifest, "fabric-span", "span agent");
}

let agent: Promise<Uint8Array> | undefined;

export const supportsAvailableResources = true;
export const supportsCoherentMemory = true;

/**
 * Start one guest per enrolled provider and connect them as one span. Needs a running provider on this machine,
 * started with fabric up or fabric join; options.home is its FABRIC_HOME.
 */
export async function openSpan(options: Omit<OpenSpanOptions, "agent" | "assetBase"> = {}): Promise<OpenSpan> {
  // Every caller shares one download. A caller's signal stops only its own wait for it.
  const loading = agent ??= loadAgent().catch(error => { agent = undefined; throw error; });
  return openFleetSpan({ ...options, agent: await untilAbort(() => loading, options.signal), assetBase: remoteBase() });
}
