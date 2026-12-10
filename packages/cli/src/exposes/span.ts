// The span a Node program imports from the Fabric remote. The agent ships beside the remote, in span/.
import { createHash } from "node:crypto";
import { readAsset, remoteBase } from "@fabric/guest/assets";
import { openSpan as openFleetSpan } from "../span-open.ts";
import type { OpenSpan, OpenSpanOptions } from "../span-open.ts";

export type { OpenSpan, OpenSpanOptions } from "../span-open.ts";
export type { SpanCommandResult, SpanRunOptions } from "@fabric/client/span-run";
export type { SpanMember, SpanMemberReceipt, SpanProcessRecord, SpanProvider, SpanReport } from "@fabric/client/span";

async function loadAgent(signal?: AbortSignal) {
  const manifest: unknown = JSON.parse(new TextDecoder().decode(await readAsset("../span/manifest.json", undefined, signal)));
  const entry = manifest !== null && typeof manifest === "object" && "linux-arm64" in manifest &&
    manifest["linux-arm64"] !== null && typeof manifest["linux-arm64"] === "object" && "fabric-span" in manifest["linux-arm64"]
    ? manifest["linux-arm64"]["fabric-span"] : undefined;
  const file = entry !== null && typeof entry === "object" && "file" in entry && typeof entry.file === "string" ? entry.file : undefined;
  const sha256 = entry !== null && typeof entry === "object" && "sha256" in entry && typeof entry.sha256 === "string" ? entry.sha256 : undefined;
  if (!file || !sha256 || !/^[0-9a-f]{64}$/.test(sha256) || file.includes("..")) throw new Error("The remote's span/manifest.json names no linux-arm64 fabric-span agent.");
  const agent = await readAsset(`../span/${file}`, undefined, signal);
  if (createHash("sha256").update(agent).digest("hex") !== sha256) throw new Error("The remote's span agent does not match its manifest.");
  return agent;
}

let agent: Promise<Uint8Array> | undefined;

/**
 * Start one guest per enrolled provider and connect them as one span. Needs a running provider on this machine,
 * started with fabric up or fabric join; options.home is its FABRIC_HOME.
 */
export async function openSpan(options: Omit<OpenSpanOptions, "agent" | "assetBase"> = {}): Promise<OpenSpan> {
  agent ??= loadAgent(options.signal).catch(error => { agent = undefined; throw error; });
  return openFleetSpan({ ...options, agent: await agent, assetBase: remoteBase() });
}
