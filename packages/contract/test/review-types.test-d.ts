import type {
  ArtifactManifest,
  Backend,
  Dictionary,
  GuestFilesystem,
  GuestJob,
  Job,
  JobEvent,
  JobId,
  JobOutcome,
  JsonSchema,
  NegotiationResult,
  Offer,
  ParseResult,
  ProcessJob,
  ProcessReceipt,
  ProviderCapabilities,
  ProviderId,
  PublisherId,
  ProviderView,
  Receipt,
  Refusal,
  Sha256,
  WasmBackend,
  WorkspacePath,
} from "../src/index.ts";

declare const provider: ProviderId;
declare const publisher: PublisherId;
declare const digest: Sha256;
declare const jobId: JobId;
declare const wasmBackend: WasmBackend;
declare const workspacePath: WorkspacePath;
declare const viewCapabilities: ProviderCapabilities;
declare const viewOffer: Offer;
declare const guest: GuestJob;
declare const process: ProcessJob;
declare const receipt: Receipt;
declare const processReceipt: ProcessReceipt;

const processMounts = { ...process, mounts: [] };
// @ts-expect-error A process job cannot mount guest filesystems.
const invalidProcessMounts: Job = processMounts;
const processBackend = { ...process, backend: "wasm" };
// @ts-expect-error A process job cannot select a guest backend.
const invalidProcessBackend: Job = processBackend;
const processMemory = { ...process, memoryMiB: 1024 };
// @ts-expect-error A process job cannot request guest memory.
const invalidProcessMemory: Job = processMemory;
const processUser = { ...process, user: "root" };
// @ts-expect-error A process job runs as the workspace provider's user.
const invalidProcessUser: Job = processUser;

const doneBase = { status: "done" as const, exitCode: 0, stdout: "", stderr: "", truncated: { stdout: false, stderr: false }, receipt };
const doneWithSignal = { ...doneBase, signal: "SIGTERM" };
// @ts-expect-error A done outcome cannot have a signal through a variable.
const invalidDone: JobOutcome = doneWithSignal;
const killedBase = { status: "killed" as const, signal: "SIGTERM", stdout: "", stderr: "", truncated: { stdout: false, stderr: false }, receipt };
const killedWithExit = { ...killedBase, exitCode: 1 };
// @ts-expect-error A killed outcome cannot have an exit code through a variable.
const invalidKilled: JobOutcome = killedWithExit;
const unknownWithCompletion = { status: "unknown" as const, reason: "Disconnected", exitCode: 0, stdout: "", stderr: "", truncated: { stdout: false, stderr: false }, receipt };
// @ts-expect-error An unknown outcome cannot carry completion fields through a variable.
const invalidUnknown: JobOutcome = unknownWithCompletion;

const nativeWithKernel = {
  kind: "native-vm" as const,
  cost: "native" as const,
  hypervisor: "kvm" as const,
  nativeLinuxImage: digest,
  wasmKernel: digest,
};
// @ts-expect-error A native backend cannot carry another backend's kernel.
const invalidBackend: Backend = nativeWithKernel;
const hereWithId = { kind: "here" as const, id: provider };
// @ts-expect-error A here placement cannot name a provider.
const invalidHere: Job = { ...guest, where: hereWithId };
const processWithCwd = { ...process, cwd: "/tmp" };
// @ts-expect-error A process job cannot carry a guest working directory.
const invalidProcessCwd: Job = processWithCwd;
const guestReceiptWithCwd = {
  kind: "guest" as const,
  job: jobId,
  provider: { id: provider, name: "provider-a" },
  timings: { queuedMs: 0, bootMs: 0, execMs: 0, stopMs: 0 },
  decided: { provider: "pinned" as const, backend: "pinned" as const },
  backend: wasmBackend,
  placement: { onlineCpus: 1, cpuList: "0", memoryMiB: 1024 },
  cwd: workspacePath,
};
// @ts-expect-error A guest receipt cannot carry a process working directory.
const invalidGuestReceipt: Receipt = guestReceiptWithCwd;
const noOwnerWithProviders = {
  kind: "no-owner" as const,
  cwd: "/workspace/rspack",
  workspaces: [] as readonly WorkspacePath[],
  providers: [provider],
};
// @ts-expect-error A no-owner refusal cannot list ambiguous providers.
const invalidRefusal: Refusal = noOwnerWithProviders;
const stoppedWithJob = { type: "stopped" as const, job: jobId };
// @ts-expect-error A stopped event cannot name a job.
const invalidEvent: JobEvent = stoppedWithJob;
const parsedWithError = {
  ok: true as const,
  value: 1,
  error: { kind: "parse-error" as const, code: "invalid-value" as const, path: "$", message: "no" },
};
// @ts-expect-error A successful parse cannot also carry an error.
const invalidParsed: ParseResult<number> = parsedWithError;
const negotiatedWithError = {
  ok: true as const,
  version: 1,
  error: { kind: "parse-error" as const, code: "invalid-value" as const, path: "$", message: "no" },
};
// @ts-expect-error A successful negotiation cannot also carry an error.
const invalidNegotiation: NegotiationResult = negotiatedWithError;
const readyWithPublisher = {
  state: "ready" as const,
  capabilities: viewCapabilities,
  offer: viewOffer,
  seenVia: "lan" as const,
  publisher,
};
// @ts-expect-error A ready provider view cannot carry an untrusted publisher.
const invalidView: ProviderView = readyWithPublisher;
const enumThroughVariable = { type: "string" as const, enum: ["one"] };
// @ts-expect-error A schema cannot combine a scalar type with an enum through a variable.
const mixedSchema: JsonSchema = enumThroughVariable;
const validEnumSchema: JsonSchema = { enum: ["one"] };
const binaryThroughVariable = { ...guest, input: new Uint8Array([0, 255]) };
// @ts-expect-error Wire jobs carry text or base64 input, not an in-process byte array.
const binaryJob: Job = binaryThroughVariable;
const processWithPlacement = { ...processReceipt, placement: { onlineCpus: 1, cpuList: "0", memoryMiB: 1024 } };
// @ts-expect-error A process receipt cannot have guest observations through a variable.
const invalidReceipt: Receipt = processWithPlacement;

declare const manifest: ArtifactManifest;
// @ts-expect-error Open dictionaries may not contain a requested key.
manifest.capabilities["absent"].contracts;

type MissingKeyIsVisible<T extends Dictionary<unknown>> =
  T extends Record<string, NonNullable<T[string]>> ? never : true;
const capabilitiesOmitMissingKeys: MissingKeyIsVisible<ArtifactManifest["capabilities"]> = true;
const envOmitsMissingKeys: MissingKeyIsVisible<NonNullable<GuestJob["env"]>> = true;
const requiredIndex: Record<string, { readonly contracts: readonly number[] }> = {};
// @ts-expect-error noUncheckedIndexedAccess includes undefined for a required index signature.
requiredIndex["absent"].contracts;

const invalidFilesystem: GuestFilesystem = {
  // @ts-expect-error The guest package alone can create an opaque filesystem handle.
  getattr: () => 42,
  readdir: () => false,
  open: () => ({ read: () => new Uint8Array() }),
};
