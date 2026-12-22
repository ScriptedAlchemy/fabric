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

function assetEntry(manifest: unknown, platform: string, name: string): SpanAssetEntry {
  const programs = manifest !== null && typeof manifest === "object" && platform in manifest
    ? (manifest as Record<string, unknown>)[platform] : undefined;
  const entry = programs !== null && typeof programs === "object" && name in programs
    ? (programs as Record<string, unknown>)[name] : undefined;
  if (entry !== null && typeof entry === "object" && "file" in entry && typeof entry.file === "string" &&
      "sha256" in entry && typeof entry.sha256 === "string") {
    const file = entry.file as string;
    const sha256 = entry.sha256 as string;
    if (!file.includes("..") && /^[0-9a-f]{64}$/.test(sha256)) return { file, sha256 };
  }
  throw new Error(`The remote's span/manifest.json names no valid ${platform} ${name} asset.`);
}

async function loadAsset(manifest: unknown, platform: string, name: string, label: string) {
  const entry = assetEntry(manifest, platform, name);
  const bytes = await readAsset(`../span/${entry.file}`);
  if (hash("sha256", bytes) !== entry.sha256) {
    throw new Error(`The remote's ${label} does not match its manifest`);
  }
  return bytes;
}

async function loadAgent(architecture: string) {
  const platform = `linux-${architecture}`;
  const manifest: unknown = JSON.parse(new TextDecoder().decode(await readAsset("../span/manifest.json")));
  // The member embeds the two C shims, but the manifest still publishes their
  // digests so an asset-cache or packaging mismatch fails before any member starts.
  await loadAsset(manifest, platform, "span-stub", "Span stub");
  await loadAsset(manifest, platform, "span-start", "Span start trampoline");
  return loadAsset(manifest, platform, "fabric-span", "span agent");
}

const agents = new Map<string, Promise<Uint8Array>>();

function sharedAgent(architecture: string) {
  let loading = agents.get(architecture);
  if (!loading) {
    loading = loadAgent(architecture).catch(error => { agents.delete(architecture); throw error; });
    agents.set(architecture, loading);
  }
  return loading;
}

export const supportsAvailableResources = true;
export const supportsCoherentMemory = true;

/**
 * Start one guest per enrolled provider and connect them as one span. Needs a running provider on this machine,
 * started with fabric up or fabric join; options.home is its FABRIC_HOME.
 */
export async function openSpan(options: Omit<OpenSpanOptions, "agent" | "assetBase"> = {}): Promise<OpenSpan> {
  // Every caller shares one download. A caller's signal stops only its own wait for it.
  const agent = (architecture: string) => untilAbort(() => sharedAgent(architecture), options.signal);
  // Check the likely agent before anything is exported or submitted. The members' own platform decides which one runs.
  await agent(options.platform === "linux/amd64" ? "amd64" : "arm64");
  return openFleetSpan({ ...options, agent, assetBase: remoteBase() });
}
