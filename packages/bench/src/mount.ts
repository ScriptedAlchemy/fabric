import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openSharedFilesystem } from "@fabric/client/filesystem-client";
import { bootNodeMachine, loadNodeRemote } from "@fabric/client/node";
import { parseExportName } from "@fabric/contract";
import { serveFilesystemShare } from "@fabric/provider/filesystem-share";
import { serve } from "@fabric/provider/serve";
import { hash } from "./derive.ts";
import { sampleLocalHostLoad } from "./local-adapter.ts";
import { readLocalMachineIdentity } from "./machine-identity.ts";
import { createMountFixture } from "./mount-fixture.ts";
import { runBenchmark } from "./runner.ts";
import type { Benchmark, Fabric } from "./types.ts";

const guestProvider = "loopback-guest";
const fileBytes = 1024 * 1024;
const command = `cp /work/input /work/output
sum=$(sha256sum /work/output)
printf '%s\n' "\${sum%% *}"`;

const benchmark: Benchmark<"wasm-loopback", string> = {
  mode: "mount",
  scope: "One Mac or Linux host, loopback HTTP, one fresh Wasm guest per round with 1 vCPU and 128 MiB requested RAM.",
  method: [
    "Serve a deterministic 1 MiB fixture from a temporary directory through a job-scoped read-write grant.",
    "Wall time includes grant issuance, guest boot and mount, copy and hash, teardown, and host verification. Execution time covers the guest copy and hash.",
    "The guest copies the input onto the same export and hashes the result through its mount. The host independently hashes the new output file and matches both digests to the input.",
    command,
  ],
  arms: ["wasm-loopback"],
  doesNotShow: [
    "Throughput or latency between physical machines or over HTTPS.",
    "Cold host storage, concurrent I/O, or sustained file transfer rates.",
  ],
  async prepare() { return guestProvider; },
  async run(_arm, provider, measure) {
    await measure({ work: "copy-and-hash-1-mib", job: { provider, backend: "wasm", command: "sh", args: ["-ec", command] } });
  },
};

export async function runLocalMountBenchmark(dist: string, rounds: number) {
  const name = parseExportName("mount-bench");
  if (!name.ok) throw new Error(name.error.message);
  const identity = await readLocalMachineIdentity();
  const kernel = await readFile(resolve(dist, "node/unkernel.wasm"));
  const imageSha256 = hash(kernel);
  const root = await mkdtemp(join(tmpdir(), "fabric-mount-bench-"));
  try {
    const payload = Buffer.alloc(fileBytes, 0x46);
    const expected = hash(payload);
    await writeFile(join(root, "input"), payload);
    const output = join(root, "output");
    const hosting = await serve(dist);
    try {
      const manifest = new URL("/node/mf-manifest.json", hosting.origin);
      await loadNodeRemote(manifest, "machine");
      const fixture = createMountFixture();
      await using share = await serveFilesystemShare(root, name.value, fixture.options);
      const adapter: Fabric = {
        async listProviders() {
          const host = { identity, load: await sampleLocalHostLoad() };
          return [{ name: guestProvider, ...host, backends: ["wasm"] }, { name: "loopback-exporter", ...host, backends: [] }];
        },
        async runJob({ command, args }, observe) {
          using session = fixture.session();
          const grant = share.approve({ ...session.identity, mode: "rw", expiresAt: Date.now() + 120_000 });
          const fs = openSharedFilesystem(grant, {
            export: share.name, exporter: share.exporter, url: share.url, mode: "rw",
            job: session.identity.job, fetch: session.fetch,
          });
          const signal = AbortSignal.timeout(90_000);
          try {
            observe("boot");
            const guest = await bootNodeMachine(manifest, { cpus: 1, memoryMiB: 128, kernel, signal });
            let result;
            try {
              await guest.mount("/work", fs);
              observe("booted");
              observe("exec");
              result = await guest.exec(command, args, { signal });
            } finally {
              observe("stop");
              await guest.stop();
            }
            if (result.exitCode === 0 && (result.stdout.trim() !== expected || hash(await readFile(output)) !== expected)) {
              throw new Error("The guest and host output digests must match the fixture");
            }
            return { ...result, backend: "wasm", imageSha256 };
          } finally {
            try { await fs.close?.(); }
            finally { await rm(output, { force: true }); }
          }
        },
      };
      return await runBenchmark(benchmark, adapter, rounds);
    } finally {
      await hosting.close();
    }
  } finally {
    await rm(root, { recursive: true });
  }
}
