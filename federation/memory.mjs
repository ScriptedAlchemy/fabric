import { readTextAsset } from "./fabric/assets.mjs";
import { probeCapabilities, requireCapabilities } from "./fabric/capabilities.mjs";
import { FabricUnavailableError } from "./fabric/errors.mjs";
import { loadAddon } from "./fabric/native.mjs";
import { normalizePolicy, pagerArguments, requiredCapabilities } from "./fabric/policy.mjs";
import { openPeer } from "./fabric/transport.mjs";
import { serveQuiescentMemory } from "./memory-provider.mjs";

export function int32View({ buffer, byteOffset, byteLength }) {
  return new Int32Array(buffer, byteOffset, byteLength / Int32Array.BYTES_PER_ELEMENT);
}

// A quiesced region moves pages between owners. It is not a shared guest:
// the lender stops touching the memory until the borrower closes.
export { serveQuiescentMemory };

// For socket transports `paging` is the stream itself, not a paging-path option.
const streamTransport = transport => transport?.kind === "sockets" ? transport : { ...transport, paging: "bridge" };

/**
 * Lend `memory` over a fabric transport (the paging stream carries the pages).
 * Resolves after the borrower closes, with page statistics and transport receipts.
 */
export async function lendRegion(memory, { transport, codec, pageSize, signal, assetBase: base } = {}) {
  signal?.throwIfAborted();
  if (transport?.kind === "rdma") requireCapabilities(await probeCapabilities({ base, rdma: transport }), ["rdma"]);
  // The lender serves pages from JavaScript, so both ends keep a stream.
  const peer = await openPeer("primary", streamTransport(transport), { base, signal });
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
  signal?.throwIfAborted();
  const policy = normalizePolicy(requested);
  const capabilities = await probeCapabilities({ base, rdma: transport?.kind === "rdma" ? transport : undefined });
  requireCapabilities(capabilities, [...requiredCapabilities(policy, capabilities), ...(transport?.kind === "rdma" ? ["rdma"] : [])]);
  const pager = await loadAddon("pager", { base });
  const peer = await openPeer("secondary", streamTransport(transport), { base, signal, onListening });
  let attached, closing;
  try {
    signal?.throwIfAborted();
    peer.control.destroy();
    peer.paging.pause();
    peer.paging._handle.readStop();
    attached = pager.exports.attach(memory, peer.paging._handle.fd, false, ...pagerArguments(policy));
  } catch (error) {
    peer.paging.destroy();
    await peer.close();
    throw error;
  }
  return {
    transport: { kind: peer.kind, reason: peer.reason },
    stats: () => attached.stats(),
    close() {
      return closing ??= (async () => {
        let stats, receipts;
        try {
          await attached.close();
          stats = attached.stats();
        } finally {
          peer.paging.destroy();
          receipts = await peer.close();
        }
        return { stats, receipts };
      })();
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
