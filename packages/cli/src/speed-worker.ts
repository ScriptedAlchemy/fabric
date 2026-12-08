import { randomBytes } from "node:crypto";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { rootRdmaHelper, startRootRdma } from "@fabric/guest/rdma";
import { bytesPerMiB, maximumSpeedMiB, minimumMemoryMiB } from "@fabric/bench/speed";
import { fabricHome } from "@fabric/provider/provider-identity";
import { httpRequest, membershipReply } from "@fabric/contract/membership-tls";
import { membershipBodyLimit, membershipOrigin, membershipProviderId, providerAddress, membershipWire } from "@fabric/contract/membership";
import { parseExportName, parseJobId } from "@fabric/contract";
import { nodeAssetBase } from "./build-dir.ts";
import { discardSpeedRoot, speedRootTransfer } from "./speed-root.ts";
import { nativeMountSpeed } from "./speed-guest.ts";
import { checkNative } from "./local.ts";
import { guardHost, measureSpeedHost, sampleSpeedHost } from "./speed-host.ts";
import { pageWork, publishSpeedFiles, useSpeedFiles } from "./speed-files.ts";
import { receiveSpeedSocket, serveSpeedSocket } from "./speed-socket.ts";

export async function runSpeedWorker(lifetime: AbortSignal) {
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(120_000)]);
  const publish = (value: unknown) => { process.stdout.write(JSON.stringify(value) + "\n"); };
  const input = membershipWire.document(await buffer(process.stdin));
  if (typeof input !== "object" || input === null || !("op" in input)) throw new Error("Expected a benchmark operation");
  if (input.op === "inspect") {
    const host = await sampleSpeedHost();
    const native = await checkNative();
    publish({ ...host, kvm: native.available && native.hypervisor === "kvm" });
  } else if (input.op === "mount-route") {
    const job = parseJobId("job" in input ? input.job : undefined);
    if (!job.ok) throw new Error(job.error.message);
    const reply = await httpRequest({ socketPath: join(fabricHome(), "control.sock"), signal,
      method: "DELETE", path: `/speed-mount/${job.value}` });
    publish(await membershipReply(reply, membershipWire.document, membershipBodyLimit));
  } else if (input.op === "discard-root") {
    const { digest, job, owner } = input as Record<string, unknown>;
    await discardSpeedRoot(digest, job, owner, signal);
    publish({ cleaned: true });
  } else {
    if (!("sizeMiB" in input) || typeof input.sizeMiB !== "number" || !Number.isSafeInteger(input.sizeMiB) ||
        input.sizeMiB < 1 || input.sizeMiB > maximumSpeedMiB) throw new Error("Invalid speed payload size");
    const sizeMiB = input.sizeMiB;
    const bytes = sizeMiB * bytesPerMiB;
    await guardHost();
    if (input.op === "native-mount") {
      publish(await nativeMountSpeed(Math.min(sizeMiB, 64), signal));
    } else if (input.op === "host") {
      const { host } = await sampleSpeedHost();
      publish(await measureSpeedHost(host.id, sizeMiB, signal));
    } else if (input.op === "listen" || input.op === "receive") {
      const { local, peer } = input as Record<string, unknown>;
      if (typeof local !== "string" || typeof peer !== "string") throw new Error("Invalid benchmark socket endpoints");
      if (input.op === "listen") {
        await serveSpeedSocket({ local, peer, tls: "tls" in input && input.tls === true, bytes }, signal, ready => publish({ ready }));
      } else {
        const { port, secret, pin } = input as Record<string, unknown>;
        if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 ||
            typeof secret !== "string" || !/^[a-f0-9]{64}$/.test(secret)) throw new Error("Invalid benchmark socket admission");
        publish(await receiveSpeedSocket({ local, peer, port, secret, bytes,
          ...(pin !== undefined && { pin: membershipProviderId(pin) }) }, signal));
      }
    } else if (input.op === "raw-listen" || input.op === "raw-connect") {
      const options = input as Record<string, unknown>;
      const { local, peer, size, requesters } = options;
      if (typeof local !== "string" || typeof peer !== "string" || !isIPv4(local) || !isIPv4(peer) ||
          typeof size !== "number" || typeof requesters !== "number" ||
          !pageWork.some(work => work.size === size && work.requesters === requesters)) throw new Error("Invalid raw RoCEv2 work");
      const reads = Math.min(256, Math.max(4, Math.ceil(bytes / size / requesters)));
      const helper = await rootRdmaHelper(nodeAssetBase, signal);
      if (!helper || !helper.interfaces.some(entry => entry.address === local)) throw new Error("needs RDMA: local RoCEv2 interface unavailable");
      const listen = input.op === "raw-listen";
      const port = listen ? 0 : options.port;
      const secret = listen ? randomBytes(32).toString("hex") : options.secret;
      if (typeof port !== "number" || !Number.isInteger(port) || port < (listen ? 0 : 1) || port > 65535 ||
          typeof secret !== "string" || !/^[a-f0-9]{64}$/.test(secret)) throw new Error("Invalid raw RoCEv2 admission");
      const child = startRootRdma(helper.path, [input.op, local, peer, String(port), String(minimumMemoryMiB),
        String(size), String(reads), String(requesters)], secret, signal);
      try {
        if (listen) {
          const match = /^READY (\d{1,5})$/.exec((await child.lines.next()).value ?? "");
          if (!match) throw new Error((await child.completion).reason || "Raw RoCEv2 listener did not open");
          publish({ ready: { port: Number(match[1]), secret } });
        }
        const line = await child.lines.next();
        const ns = /^OK (\d+)$/.exec(line.value ?? "")?.[1];
        const result = await child.completion;
        if (result.code !== 0 || ns === undefined) throw new Error(result.reason || "Raw RoCEv2 exchange failed");
        if (!listen) publish({ size, requesters, reads, ms: Number(ns) / 1e6 });
      } finally {
        child.stop();
        await child.completion;
      }
    } else if (input.op === "root") {
      const { peer, url, local, destination, rdma } = input as Record<string, unknown>;
      if (typeof local !== "string" || typeof destination !== "string" || !isIPv4(local) || !isIPv4(destination)) {
        throw new Error("Invalid root transfer link");
      }
      const target = { id: membershipProviderId(peer), url: membershipOrigin(url) };
      publish(await speedRootTransfer(target, sizeMiB, rdma === true ? { sender: local, receiver: destination } : undefined,
        signal, (root, job, owner) => publish({ rootStage: { digest: root.sha256, job, owner } })));
    } else if (input.op === "export" || input.op === "filesystem") {
      const { name, peer, target, local, rdma } = input as Record<string, unknown>;
      const parsed = parseExportName(name);
      if (!parsed.ok) throw new Error(parsed.error.message);
      if (input.op === "export") {
        await publishSpeedFiles(sizeMiB, membershipProviderId(peer), parsed.value, signal, () => publish({ ready: true }));
      } else {
        if (typeof local !== "string" || !isIPv4(local)) throw new Error("Invalid filesystem benchmark source");
        publish(await useSpeedFiles(providerAddress(target), parsed.value, sizeMiB, rdma === true, local, signal));
      }
    } else {
      throw new Error("Unknown speed operation");
    }
  }
}
