export const digest = "a".repeat(64);
export const providerId = `SHA256:${"b".repeat(64)}`;
export const publisherId = `SHA256:${"c".repeat(64)}`;
export const jobId = "job-123";

export const wasmBackend = {
  kind: "wasm",
  cost: "emulated",
  wasmKernel: digest,
  jit: true,
};

export const nativeBackend = {
  kind: "native-vm",
  cost: "native",
  hypervisor: "kvm",
  nativeLinuxImage: digest,
};

export const processBackend = {
  kind: "process",
  cost: "host-user",
  user: "operator",
};

export const guestJob = {
  isolation: "guest",
  where: { kind: "any" },
  command: "sha256sum",
  args: ["/work/input.bin"],
  cpus: 2,
  memoryMiB: 2048,
  mounts: [{ export: "fixtures", at: "/work", mode: "ro" }],
};

export const processJob = {
  isolation: "process",
  where: { kind: "workspace", cwd: "/workspace/rspack" },
  command: "cargo",
  args: ["check"],
  timeoutMs: 30_000,
};

export const providerCapabilities = {
  schema: 1,
  id: providerId,
  name: "provider-a",
  platform: "linux-arm64",
  release: {
    name: `fabric_${digest}`,
    publisher: publisherId,
    version: "0.1.0",
    artifactManifest: digest,
  },
  contracts: { "fabric.run": [1, 2], "fabric.files": [1] },
  backends: [wasmBackend],
  unavailable: [{ kind: "native-vm", why: "No image is installed.", fix: "Run fabric image build." }],
  limits: { cores: 20, capacitySlots: 4, maxGuestMemoryMiB: 8192, maxSeconds: 3600 },
  workspaces: ["rspack"],
};

export const offer = {
  provider: providerId,
  freeCores: 12,
  freeSlots: 2,
  freeMemoryMiB: 4096,
  freeGuestBudgetMiB: 4096,
  at: 1_800_000_000_000,
};

export const capabilityDescriptor = {
  id: "acme.snapshots",
  contracts: [1, 3, 4],
  verbs: [
    {
      name: "create",
      description: "Create a snapshot.",
      input: { type: "object", required: ["name"], properties: { name: { type: "string" } } },
      output: { type: "object", properties: { digest: { type: "string" } } },
    },
  ],
};

const receiptCommon = {
  job: jobId,
  provider: { id: providerId, name: "provider-a" },
  timings: { queuedMs: 2, bootMs: 10, execMs: 50, stopMs: 1 },
  decided: { provider: "first-fit", backend: "provider-rule" },
};

export const guestReceipt = {
  ...receiptCommon,
  kind: "guest",
  backend: wasmBackend,
  placement: { onlineCpus: 2, cpuList: "0-1", memoryMiB: 2048 },
};

export const processReceipt = {
  ...receiptCommon,
  kind: "process",
  backend: processBackend,
  cwd: "/workspace/rspack",
  decided: { provider: "workspace-owner", backend: "provider-rule" },
};

export const doneOutcome = {
  status: "done",
  exitCode: 0,
  stdout: "digest\n",
  stderr: "",
  truncated: { stdout: false, stderr: false },
  receipt: guestReceipt,
};

export const artifactManifest = {
  schema: 1,
  publisher: publisherId,
  files: [{ path: "dist/run.js", sha256: digest, bytes: 1024 }],
  capabilities: { "fabric.run": { expose: "./run", contracts: [1, 2] } },
  kernels: [digest],
};
