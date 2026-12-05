import type {
  ArtifactManifest,
  Dictionary,
  GuestFilesystem,
  GuestJob,
  Job,
  JobOutcome,
  JsonSchema,
  PlacedJob,
  ProcessJob,
  ProcessReceipt,
  ProviderId,
  Receipt,
  RunCapability,
} from "../src/index.ts";

declare const provider: ProviderId;
declare const guest: GuestJob;
declare const process: ProcessJob;
declare const receipt: Receipt;
declare const processReceipt: ProcessReceipt;
declare const placed: PlacedJob;
declare const run: RunCapability;

const hosts = { ...guest, hosts: [provider] };
// @ts-expect-error A job cannot name multiple hosts through a variable.
const invalidHosts: Job = hosts;
const ids = { ...guest, ids: [provider] };
// @ts-expect-error A job cannot carry multiple provider ids through a variable.
const invalidIds: Job = ids;
const peers = { ...guest, peers: [provider] };
// @ts-expect-error A job cannot name peers.
const invalidPeers: Job = peers;
const members = { ...guest, members: [provider] };
// @ts-expect-error A job cannot name members.
const invalidMembers: Job = members;
const reserve = { ...guest, reserve: [provider] };
// @ts-expect-error A job cannot reserve machines.
const invalidReserve: Job = reserve;
const nestedIds = { ...guest, where: { kind: "provider", id: provider, ids: [provider] } };
// @ts-expect-error A placement cannot name multiple providers.
const invalidNestedIds: Job = nestedIds;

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

const doneWithSignal = { status: "done", exitCode: 0, signal: "SIGTERM", stdout: "", stderr: "", truncated: { stdout: false, stderr: false }, receipt };
// @ts-expect-error A done outcome cannot have a signal through a variable.
const invalidDone: JobOutcome = doneWithSignal;
const killedWithExit = { status: "killed", exitCode: 1, signal: "SIGTERM", stdout: "", stderr: "", truncated: { stdout: false, stderr: false }, receipt };
// @ts-expect-error A killed outcome cannot have an exit code through a variable.
const invalidKilled: JobOutcome = killedWithExit;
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

// @ts-expect-error RunCapability accepts only provider-bound jobs.
run.run(guest);
const placedCopy = { ...placed };
// @ts-expect-error A spread does not retain private placement authority.
run.run(placedCopy);
run.run(placed, { signal: new AbortController().signal, onEvent: () => {} });
const withSignal = { ...guest, signal: new AbortController().signal };
// @ts-expect-error Cancellation is per call, not serialisable job data.
const invalidSignal: Job = withSignal;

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
