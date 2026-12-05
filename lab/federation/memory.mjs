import { readTextAsset } from "../../federation/fabric/assets.mjs";
import { probeCapabilities, requireCapabilities } from "./fabric/capabilities.mjs";
import { FabricUnavailableError } from "../../federation/fabric/errors.mjs";
import { loadAddon } from "../../federation/fabric/native.mjs";
import { normalizePolicy, pagerArguments, requiredCapabilities } from "./fabric/policy.mjs";
import { openPeer } from "./fabric/transport.mjs";
import { serveQuiescentMemory } from "./memory-provider.mjs";

export function int32View({ buffer, byteOffset, byteLength }) {
  return new Int32Array(buffer, byteOffset, byteLength / Int32Array.BYTES_PER_ELEMENT);
}

// A quiesced region moves pages between owners. It is not a shared guest:
// the lender stops touching the memory until the borrower closes.
export { serveQuiescentMemory };

/**
 * Lend `memory` over a fabric transport (the paging stream carries the pages).
 * Resolves after the borrower closes, with page statistics and transport receipts.
 */
export async function lendRegion(memory, { transport, codec, pageSize, signal, assetBase: base } = {}) {
  if (transport?.kind === "rdma") requireCapabilities(await probeCapabilities({ base, rdma: transport }), ["rdma"]);
  // The lender serves pages from JavaScript, so both ends keep a stream.
  const peer = await openPeer("primary", { ...transport, paging: "bridge" }, { base, signal });
  let stats, receipts;
  try {
    peer.control.end();
    stats = await serveQuiescentMemory(memory, { stream: peer.paging, codec, pageSize, signal });
  } finally {
    receipts = await peer.close();
  }
  return { stats, receipts, transport: { kind: peer.kind, reason: peer.reason } };
}

/**
 * Borrow a lent region into `memory`, a fixed-size shared Wasm memory of the
 * same length. Pages fault in from the lender on first access. close() returns
 * every page the borrower wrote and resolves with this side's counters.
 */
export async function borrowRegion(memory, { transport, policy: requested, signal, assetBase: base, onListening } = {}) {
  const policy = normalizePolicy(requested);
  const capabilities = await probeCapabilities({ base, rdma: transport?.kind === "rdma" ? transport : undefined });
  requireCapabilities(capabilities, [...requiredCapabilities(policy, capabilities), ...(transport?.kind === "rdma" ? ["rdma"] : [])]);
  const pager = await loadAddon("pager", { base });
  const peer = await openPeer("secondary", { ...transport, paging: "bridge" }, { base, signal, onListening });
  peer.control.destroy();
  peer.paging.pause();
  peer.paging._handle.readStop();
  const attached = pager.exports.attach(memory, peer.paging._handle.fd, false, ...pagerArguments(policy));
  return {
    transport: { kind: peer.kind, reason: peer.reason },
    stats: () => attached.stats(),
    async close() {
      await attached.close();
      const stats = attached.stats();
      peer.paging.destroy();
      return { stats, receipts: await peer.close() };
    },
  };
}

/** The remote's Metal LZ4 page codec for lent regions on Apple Silicon. */
export async function openMetalCodec({ assetBase } = {}) {
  if (process.platform !== "darwin") throw new FabricUnavailableError("metal", "Metal needs macOS");
  const addon = await loadAddon("metal-codec", { base: assetBase });
  if (!addon.exports) throw new FabricUnavailableError("metal", addon.reason);
  return addon.exports.openSource(await readTextAsset("metal-page-codec.metal", assetBase));
}
