import { createHash } from "node:crypto";
import { filesystemBytesType, filesystemWriteHeader, parseRootRdmaFrame, readLines } from "@fabric/contract";
import type { MountGrant } from "@fabric/contract";
import { parseRdmaFilesystemResponse, rdmaFilesystemHeader } from "@fabric/contract/filesystem-rdma";
import type { ProviderAddress } from "@fabric/contract/membership";
import { certificateIdentity, pinnedRequest } from "@fabric/contract/membership-tls";
import type { IdentityKey } from "@fabric/contract/membership-tls";
import { untilAbort } from "@fabric/client/abort";
import { bufferedFilesystemResponse } from "@fabric/client/filesystem-client";
import type { FilesystemFetch } from "@fabric/client/filesystem-client";
import type { LinkInterface } from "@fabric/contract/transports";
import { invalidateTransportSelection, selectTransports } from "@fabric/contract/transports";
import type { RootRdmaLink } from "@fabric/contract";
import { probeTransports } from "@fabric/guest/rdma";
import type { rootRdmaHelper } from "@fabric/guest/rdma";
import { startRdmaChannel } from "@fabric/guest/rdma-channel";

type Helper = NonNullable<Awaited<ReturnType<typeof rootRdmaHelper>>>;

export async function openMountChannel(target: ProviderAddress, key: IdentityKey, grant: MountGrant, helper: Helper,
  floorMiB: number, lifetime: AbortSignal, local: readonly LinkInterface[] = helper.interfaces) {
  if (target.id === certificateIdentity(key.cert)) return;
  const { candidates: routes } = await selectTransports(local, target, { kind: "rocev2", probe: probeTransports(helper, floorMiB) });
  for (const route of routes) {
    lifetime.throwIfAborted();
    if (route.kind !== "rocev2") continue;
    const failed = () => invalidateTransportSelection(local, target, "rocev2");
    const channel = await connectMountChannel(target, key, grant, helper, floorMiB, lifetime,
      { sender: route.local, receiver: route.remote }, failed, local);
    if (channel) return channel;
    failed();
  }
}

async function connectMountChannel(target: ProviderAddress, key: IdentityKey, grant: MountGrant, helper: Helper,
  floorMiB: number, lifetime: AbortSignal, link: RootRdmaLink, failed: () => void, localLinks: readonly LinkInterface[]) {
  const control = new AbortController();
  const setup = setTimeout(() => control.abort(), 5_000);
  setup.unref();
  const signal = AbortSignal.any([lifetime, control.signal]);
  let channel: ReturnType<typeof startRdmaChannel> | undefined;
  let opened = false;
  try {
    const url = new URL("v1/rdma", grant.url);
    const reply = await pinnedRequest(target, url.pathname, {
      signal, localLinks, method: "POST", headers: { authorization: `Bearer ${grant.token}`, "content-type": "application/json" },
      body: JSON.stringify(link),
    }, key);
    if (reply.statusCode !== 200) return;
    const lines = readLines(reply)[Symbol.asyncIterator]();
    const connect = parseRootRdmaFrame((await lines.next()).value ?? "");
    if (!connect.ok || connect.value.status !== "connect" || connect.value.ports.length !== 1) return;
    channel = startRdmaChannel(helper.path, ["connect", link.sender, link.receiver, String(connect.value.ports[0]), String(floorMiB)],
      connect.value.secret, signal, helper.allocate);
    await untilAbort(() => channel!.ready(), signal);
    opened = true;
    void lines.next().catch(() => {}).finally(() => control.abort());
    void channel.completion.then(() => control.abort());
    const mounted = mountChannel(channel, failed);
    return { ...mounted, link, async close() { control.abort(); mounted.close(); await channel?.completion; } };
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

export function mountChannel(channel: Pick<ReturnType<typeof startRdmaChannel>, "send" | "receive" | "close" | "closed">, failed?: () => void) {
  let tail: Promise<unknown> = Promise.resolve();
  let failure: unknown;
  return {
    bind(grant: Pick<MountGrant, "url" | "export" | "token">, lifetime: AbortSignal): FilesystemFetch {
      const scope = createHash("sha256").update(grant.token).digest("hex");
      const route = new URL("v1/filesystem", grant.url).href;
      return async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url !== route || init?.method !== "POST") throw new Error("Unexpected mount grant request");
        const headers = new Headers(init.headers);
        const writeArgs = headers.get(filesystemWriteHeader) ?? undefined;
        const body = init.body;
        if (typeof body !== "string" && !(body instanceof Uint8Array)) throw new TypeError("Expected a filesystem request body");
        // The exporter releases this channel's handles when it closes, including handles whose replies were lost.
        if (typeof body === "string" && body.startsWith('{"op":"closeFile",') &&
            (lifetime.aborted || channel.closed || failure !== undefined)) return Response.json({ result: null });
        const signal = init.signal ?? AbortSignal.timeout(30_000);
        const request = tail.then(async () => {
          signal.throwIfAborted();
          if (failure !== undefined) throw failure;
          const payload = typeof body === "string" ? Buffer.from(body) : body;
          const header = rdmaFilesystemHeader({ export: grant.export, scope, writeArgs }, payload.length);
          const stop = () => channel.close();
          signal.addEventListener("abort", stop, { once: true });
          try {
            await channel.send(header, payload);
            const reply = parseRdmaFilesystemResponse(await channel.receive());
            return bufferedFilesystemResponse(reply.body, reply.status, {
              "content-type": reply.binary ? filesystemBytesType : "application/json",
              "content-length": String(reply.body.length),
            });
          } catch (error) {
            failure = error;
            if (!signal.aborted) failed?.();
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
