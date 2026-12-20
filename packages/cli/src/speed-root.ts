import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile, open } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { bytesPerMiB, minimumMemoryMiB } from "@fabric/bench/speed";
import { stageGuestRoot } from "@fabric/client/guest-root-upload";
import type { RdmaRootSource } from "@fabric/client/guest-root-upload";
import { parseJobId, parseSha256 } from "@fabric/contract";
import type { GuestRoot, JobId, ProviderId } from "@fabric/contract";
import { membershipBodyLimit, membershipProviderId, membershipWire } from "@fabric/contract/membership";
import type { ProviderAddress } from "@fabric/contract/membership";
import { membershipReply } from "@fabric/contract/membership-tls";
import { field } from "@fabric/contract/wire";
import { detectRdma, startRootRdma } from "@fabric/guest/rdma";
import { inspectRootArchive } from "@fabric/guest/root-image";
import { fabricHome, providerIdentity } from "@fabric/provider/provider-identity";
import { nativeAssetBase, nativeImageDir } from "./build-dir.ts";
import { requestControl } from "./control-socket.ts";
import { discoverMembership } from "./enrollment.ts";

const exec = promisify(execFile);

export async function speedRootTransfer(target: ProviderAddress, sizeMiB: number, link: { sender: string; receiver: string } | undefined,
  signal: AbortSignal, staged: (root: GuestRoot, job: JobId, member: ProviderId) => void) {
  const home = fabricHome();
  const scratch = await mkdtemp(join(home, ".speed-root-"));
  try {
    const archive = join(scratch, "root.tar");
    await Promise.all(["bin", "etc", "tmp"].map(name => mkdir(join(scratch, name))));
    const initrd = gunzipSync(await readFile(join(nativeImageDir, "initramfs.cpio.gz"), { signal }));
    const busybox = execFileSync("cpio", ["-i", "--quiet", "--to-stdout", "bin/busybox", "./bin/busybox"],
      { input: initrd, maxBuffer: 8 * bytesPerMiB, timeout: 5000 });
    if (busybox.length < 4096 || busybox.subarray(0, 4).toString("hex") !== "7f454c46") throw new Error("Native initramfs did not contain executable BusyBox");
    await writeFile(join(scratch, "bin/busybox"), busybox, { mode: 0o755, signal });
    await Promise.all(["sh", "dd", "sha256sum", "stat"].map(name => symlink("busybox", join(scratch, "bin", name))));
    await writeFile(join(scratch, "etc/passwd"), "root:x:0:0:root:/root:/bin/sh\n", { signal });
    const data = await open(join(scratch, "source"), "wx", 0o600);
    try {
      const block = Buffer.alloc(bytesPerMiB, 0x53);
      Buffer.from(randomUUID()).copy(block);
      for (let index = 0; index < sizeMiB; index++) { signal.throwIfAborted(); await data.writeFile(block); }
    } finally { await data.close(); }
    await exec("tar", ["--format=ustar", "-C", scratch, "-cf", archive, "bin", "etc", "tmp", "source"], { signal, timeout: 15_000 });
    const root = await inspectRootArchive(archive, signal);
    const request = parseJobId(randomUUID());
    if (!request.ok) throw new Error(request.error.message);
    const [{ client }, key] = await Promise.all([discoverMembership(home), providerIdentity(home)]);
    const grant = await client.grant(target.id, "guest-jobs", signal);
    const helper = link && (await detectRdma(nativeAssetBase, signal)).helper;
    if (link && !helper) return { reason: "needs RDMA: local root sender is unavailable" };
    const rdma: RdmaRootSource | undefined = link && helper ? {
      request: { links: [link] },
      async send(ports, secret, signal) {
        const child = startRootRdma(helper.path, ["send", archive, String(root.archiveBytes), root.sha256, String(minimumMemoryMiB),
          link.sender, link.receiver, String(ports[0])], secret, signal);
        try {
          const ns = /^OK (\d+)$/.exec((await child.lines.next()).value ?? "")?.[1];
          const result = await child.completion;
          return result.code === 0 && ns ? { transferMs: Number(ns) / 1e6 } : { reason: result.reason || "RoCEv2 sender failed", ...(result.code === 75 && { notDispatched: true as const }) };
        } finally { child.stop(); await child.completion; }
      },
    } : undefined;
    staged(root, request.value, key.id);
    const result = await stageGuestRoot(target, grant, request.value, root, () => createReadStream(archive, { signal }), signal, rdma && [rdma]);
    if (result.status !== "ready") throw new Error(result.reason);
    if (!result.transfer) throw new Error("Cold root archive had no transfer timing");
    return { ...result.transfer, root };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

export async function discardSpeedRoot(digest: unknown, jobText: unknown, owner: unknown, signal: AbortSignal) {
  const sha256 = parseSha256(digest), job = parseJobId(jobText);
  if (!sha256.ok || !job.ok) throw new Error("Invalid root cleanup identity");
  const member = membershipProviderId(owner);
  const response = await requestControl(fabricHome(), {
    path: `/roots/${sha256.value}/${job.value}/${member}`, method: "DELETE", signal });
  const document = await membershipReply(response, membershipWire.document, membershipBodyLimit);
  if (typeof field(document, "removed") !== "boolean") throw new Error("Missing root cleanup acknowledgement");
}
