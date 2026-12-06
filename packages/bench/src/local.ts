import type { Benchmark, Measure } from "./types.ts";

const workloads = [
  {
    work: "hash-256-mib",
    script: `sum=$(dd if=/dev/zero bs=1M count=256 2>/dev/null | sha256sum)
[ "\${sum%% *}" = a6d72ac7690f53be6ae46ba88506bd97302a093f7108472bd9efc3cefda06484 ]
printf '%s\\n' "\${sum%% *}"`,
  },
  {
    work: "small-file-build",
    script: `mkdir /tmp/fabric-bench
cd /tmp/fabric-bench
i=0
while [ "$i" -lt 256 ]; do
  printf 'const item = %s;\\nconst input = "fabric-bench";\\n' "$i" > "$i.src"
  gzip -c < "$i.src" > "$i.gz"
  gzip -dc < "$i.gz" > "$i.out"
  sum=$(sha256sum "$i.out")
  printf '%s\\n' "\${sum%% *}" >> manifest
  rm "$i.src" "$i.gz" "$i.out"
  i=$((i+1))
done
sum=$(sha256sum manifest)
[ "\${sum%% *}" = 8e776edcb7836203e4293937b5f773181befba2d352aacbf2285edf2c7a17a8e ]
cd /tmp
rm -r fabric-bench
printf '%s\\n' "\${sum%% *}"`,
  },
] as const;

export function localBenchmark(nativeUnavailable?: string): Benchmark<"wasm" | "native-vm", string> {
  return {
    mode: "local",
    scope: "Cold one-vCPU local guest jobs with 768 MiB requested RAM, using the bundled Wasm kernel and reference native VM image.",
    method: [
      "Each arm runs both workloads in the listed order, with a fresh guest for each workload.",
      "Wall time covers the whole host-side dispatch through teardown. Boot covers the backend boot event through readiness, including the Wasm guest probe. Execution covers host-side dispatch through the stop event before teardown.",
      "The native runner revalidates its signed helper and image before its boot event. Wasm kernel bytes and their digest are loaded before timing. The native image digest is the manifest hash for the verified kernel and initramfs.",
      ...workloads.map(({ work, script }) => `${work}: /bin/sh -ec\n${script}`),
    ],
    arms: ["wasm", "native-vm"],
    doesNotShow: [
      "Performance on other machines, architectures, or under different host load.",
      "Multi-vCPU or concurrent jobs.",
      "Network or shared-storage performance.",
      "Real compiler, linker, or persistent-storage behavior.",
      "The isolated effect of virtualization with identical kernel and userland builds.",
    ],
    async prepare(_, [provider]) { return provider.name; },
    unavailable: arm => arm === "native-vm" ? nativeUnavailable : undefined,
    async run(backend, provider, measure) { await runWorkloads(backend, provider, measure); },
  };
}

export function portableBenchmark(): Benchmark<"wasm", string> {
  return {
    mode: "portable",
    scope: "Cold one-vCPU Wasm guest jobs with 768 MiB requested RAM on one local host. The portable preset uses Wasm and does not start a native VM.",
    method: [
      "The arm runs both workloads in the listed order, with a fresh Wasm guest for each workload.",
      "Wall time covers the whole host-side dispatch through teardown. Boot covers the Wasm boot event through readiness, including the guest probe. Execution covers host-side dispatch through the stop event before teardown.",
      "Wasm kernel bytes and their digest are loaded before timing.",
      ...workloads.map(({ work, script }) => `${work}: /bin/sh -ec\n${script}`),
    ],
    arms: ["wasm"],
    doesNotShow: [
      "Native VM performance.",
      "Performance on other machines, architectures, or under different host load.",
      "Multi-vCPU or concurrent jobs.",
      "Network or shared-storage performance.",
      "Real compiler, linker, or persistent-storage behavior.",
    ],
    async prepare(_, [provider]) { return provider.name; },
    async run(backend, provider, measure) { await runWorkloads(backend, provider, measure); },
  };
}

async function runWorkloads(backend: string, provider: string, measure: Measure) {
  for (const { work, script } of workloads) {
    await measure({ work, job: {
      provider, backend, command: "/bin/sh", args: ["-ec", script], cpus: 1, memoryMiB: 768,
    } });
  }
}
