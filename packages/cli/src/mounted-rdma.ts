import { createHash } from "node:crypto";
import { filesystemBytesType, filesystemWriteHeader, parseRootRdmaFrame, readLines } from "@fabric/contract";
import type { MountGrant } from "@fabric/contract";
import { legacyRdmaFrameBytes, parseRdmaFilesystemResponse, rdmaFilesystemFrame, rdmaFrameBytes, rdmaFrameHeader } from "@fabric/contract/filesystem-rdma";
import type { ProviderAddress } from "@fabric/contract/membership";
import { certificateIdentity, pinnedRequest } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import { untilAbort } from "@fabric/client/abort";
import { selectRootRdmaLinks } from "@fabric/guest/rdma";
import type { rootRdmaHelper } from "@fabric/guest/rdma";
import { startRdmaChannel } from "@fabric/guest/rdma-channel";

type Helper = NonNullable<Awaited<ReturnType<typeof rootRdmaHelper>>>;

export async function openMountChannel(target: ProviderAddress, key: IdentityKey, grant: MountGrant, helper: Helper,
  floorMiB: number, lifetime: AbortSignal) {
  if (target.id === certificateIdentity(key.cert)) return;
  const candidates = [...(target.links ?? []).map(link => new URL(link.url).hostname), new URL(target.url).hostname];
  const [link] = selectRootRdmaLinks(helper.interfaces, candidates);
  if (!link) return;
  const control = new AbortController();
  const setup = setTimeout(() => control.abort(), 5_000);
  setup.unref();
  const signal = AbortSignal.any([lifetime, control.signal]);
  let channel: ReturnType<typeof startRdmaChannel> | undefined;
  let opened = false;
  try {
    const url = new URL("v1/rdma", grant.url);
    const reply = await pinnedRequest(target, url.pathname, {
      signal, method: "POST", headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json",
        [rdmaFrameHeader]: String(rdmaFrameBytes) },
      body: JSON.stringify(link),
    }, key);
    if (reply.statusCode !== 200) return;
    const lines = readLines(reply)[Symbol.asyncIterator]();
    const connect = parseRootRdmaFrame((await lines.next()).value ?? "");
    if (!connect.ok || connect.value.status !== "connect" || connect.value.ports.length !== 1) return;
    const frameBytes = reply.headers[rdmaFrameHeader] === String(rdmaFrameBytes) ? rdmaFrameBytes : legacyRdmaFrameBytes;
    channel = startRdmaChannel(helper.path, ["connect", link.sender, link.receiver, String(connect.value.ports[0]), String(floorMiB)],
      connect.value.secret, signal, frameBytes, helper.allocate);
    await untilAbort(() => channel!.ready(), signal);
    opened = true;
    void lines.next().catch(() => {}).finally(() => control.abort());
    void channel.completion.then(() => control.abort());
    const mounted = mountChannel(channel);
    return { ...mounted, async close() { control.abort(); mounted.close(); await channel?.completion; } };
  } catch {
    lifetime.throwIfAborted();
  } finally {
    clearTimeout(setup);
    if (!opened) {
      control.abort();
      await channel?.completion;
    }
  }
}

export function mountChannel(channel: Pick<ReturnType<typeof startRdmaChannel>, "send" | "receive" | "close" | "closed">) {
  let tail: Promise<unknown> = Promise.resolve();
  let failure: unknown;
  return {
    bind(grant: Pick<MountGrant, "url" | "export" | "token">, lifetime: AbortSignal): typeof globalThis.fetch {
      const scope = createHash("sha256").update(grant.token).digest("hex");
      const route = new URL("v1/filesystem", grant.url).href;
      return async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url !== route || init?.method !== "POST") throw new Error("Unexpected mount grant request");
        const headers = new Headers(init.headers);
        const writeArgs = headers.get(filesystemWriteHeader) ?? undefined;
        const binaryRead = headers.get("accept") === filesystemBytesType;
        const body = init.body;
        if (typeof body !== "string" && !(body instanceof Uint8Array)) throw new TypeError("Expected a filesystem request body");
        // The exporter releases this channel's handles when it closes, including handles whose replies were lost.
        if (typeof body === "string" && body.startsWith('{"op":"closeFile",') &&
            (lifetime.aborted || channel.closed || failure !== undefined)) return Response.json({ result: null });
        const signal = init.signal ?? AbortSignal.timeout(30_000);
        const request = tail.then(async () => {
          signal.throwIfAborted();
          if (failure !== undefined) throw failure;
          const frame = rdmaFilesystemFrame({ export: grant.export, scope, binaryRead, writeArgs },
            typeof body === "string" ? Buffer.from(body) : body);
          const stop = () => channel.close();
          signal.addEventListener("abort", stop, { once: true });
          try {
            await channel.send(frame);
            const reply = parseRdmaFilesystemResponse(await channel.receive());
            const bytes = reply.body.buffer instanceof ArrayBuffer
              ? new Uint8Array(reply.body.buffer, reply.body.byteOffset, reply.body.byteLength)
              : Uint8Array.from(reply.body);
            return new Response(bytes, { status: reply.status, headers: {
              "content-type": reply.binary ? filesystemBytesType : "application/json",
              "content-length": String(reply.body.length),
            } });
          } catch (error) {
            failure = error;
            channel.close();
            throw error;
          } finally {
            signal.removeEventListener("abort", stop);
          }
        });
        tail = request.catch(() => {});
        return untilAbort(() => request, signal);
      };
    },
    close: channel.close,
  };
}
