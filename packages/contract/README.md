# `@fabric/contract`

This package defines Fabric's shared types and boundary parsers. It has no runtime dependencies.

## Threat model

Untrusted input arrives from another machine as JSON text. Use each `parseXxxJson(text)` entry point at that boundary. The parser rejects text larger than 16 MiB of UTF-8, invalid JSON, and invalid contract data without throwing.

One strict decoder serves every JSON entry point. Before calling the platform JSON decoder, it scans the complete input and rejects duplicate member names, including names that differ only by escapes; raw or escaped lone surrogates; depth or node overflow; and lossy number tokens. A number must denote the same decimal value as the JavaScript number it produces. Exact alternative notation such as `1e3`, `1000`, `0.100`, and `0.1` is accepted, while `0.99999999999999999` does not silently become `1`. Negative zero is normalized to zero. No contract value is built until these checks pass.

Typed callers in the same process can pass an already decoded value to `parseXxx(value)`. That value must be plain JSON data. Every string and member name must be well-formed Unicode. Proxies, accessors, class instances, typed arrays, symbols, and sparse arrays are not JSON data. Hostile objects from the caller's own process are out of scope because that code already has the process's authority. The plain-data check still rejects them instead of interpreting them as contract data.

Job input on the wire is a string or `{ "base64": "..." }`. The `guestJob` and `processJob` constructors convert `Uint8Array` input to that wire shape and return the same parse result the job parser would. A constructor refuses input that would exceed a parser limit, including a base64 string longer than 65,536 characters. Parsers never accept in-process byte arrays. `releaseNameFor` formats a parsed digest; its result is a release name the release parser accepts.

## Terms

| Term | Meaning |
|---|---|
| Fabric | A named set of providers connected by per-provider credentials and scopes. |
| Provider | An enrolled machine that executes whole jobs. |
| Remote | A Module Federation manifest and container registration for one release. |
| Capability | One versioned provider function exposed by a release. |
| Job | One command with one lifecycle on exactly one provider. |
| Backend | The verified artifact or OS user that executed a job. |
| Workspace | A named worktree owned by one provider. |
| Export | A directory that a provider serves to guests. |
| Preset | Inspectable placement and backend decisions for one command style. |
| Receipt | The provider, backend, decisions, timings, and observations for a started job. |
| Application service | A persistent capability instance on an explicit application host, with its own release and dependency lifetime. |

Application host requests, responses, service descriptions and references use the separate `@fabric/contract/application` subpath and its strict parser pairs. The application protocol composes capability instances without changing the Linux job contract. An artifact manifest keeps its `kernels` field; application-only releases use an empty array, while every declared digest and every executable file remain validated.

## Identifier parsers

Each parser returns `{ ok: true, value }` or `{ ok: false, error }`. The error names the first invalid path. No cast is needed.

```ts
import {
  parseExportName,
  parseJobId,
  parseProviderId,
  parsePublisherId,
  parseReleaseName,
  parseSha256,
  parseWorkspaceName,
  parseWorkspacePath,
} from "@fabric/contract";

const digest = "a".repeat(64);
parseProviderId(`SHA256:${"b".repeat(64)}`);
parsePublisherId(`SHA256:${"c".repeat(64)}`);
parseSha256(digest);
parseJobId("job-123");
parseWorkspaceName("rspack");
parseWorkspacePath("/workspace/rspack/crates/core");
parseExportName("fixtures");
parseReleaseName(`fabric_${digest}`);
```

## Boundary parsers

The examples pass plain data. Each parser rejects unknown fields and invalid nested values. `MountGrant` has value and JSON parsers. `parseJobEvent` and `parseJobEventJson` parse the accepted, booted, and stopped events in `JobStatusEvent`. A `JobEvent` output event carries a `Uint8Array` in its `data` field.

To add a wire type, define its closed shape in `types.ts`, implement `parseXxx` and `parseXxxJson`, export both from `src/index.ts`, and add the parser pair and representative documents to the wire registry in `test/third-review.test.ts`. Nested-only shapes use their containing document's parser and do not need a separate public pair.

```ts
import {
  parseCapabilityDescriptor,
  parseJob,
  parseJobOutcome,
  parseOffer,
  parseProviderCapabilities,
  parseReceipt,
} from "@fabric/contract";

const digest = "a".repeat(64);
const provider = `SHA256:${"b".repeat(64)}`;

parseJob({ isolation: "guest", where: { kind: "any" }, command: "uname", args: ["-sm"] });

parseProviderCapabilities({
  schema: 1,
  id: provider,
  name: "provider-a",
  platform: "linux-arm64",
  release: { name: `fabric_${digest}`, publisher: provider, version: "1.0.0", artifactManifest: digest },
  backends: [],
  unavailable: [{ kind: "wasm", why: "No kernel is installed.", fix: "Install a release." }],
  limits: { cores: 20, capacitySlots: 4, maxGuestMemoryMiB: 8192, maxSeconds: 3600 },
  workspaces: ["rspack"],
});

parseOffer({ provider, freeCores: 12, freeSlots: 2, freeMemoryMiB: 4096, at: Date.now() });

parseCapabilityDescriptor({
  id: "acme.snapshots",
  contract: 1,
  verbs: [{ name: "create", description: "Create a snapshot.", input: { type: "object" }, output: { type: "object" } }],
});

parseJobOutcome({ status: "unknown", reason: "The acceptance response was not received." });

parseReceipt({
  kind: "process",
  job: "job-123",
  provider: { id: provider, name: "provider-a" },
  backend: { kind: "process", cost: "host-user", user: "operator" },
  timings: { queuedMs: 2, bootMs: 0, execMs: 50, stopMs: 1 },
  decided: { provider: "workspace-owner", backend: "provider-rule" },
  cwd: "/workspace/rspack",
});
```

A Wasm guest receipt carries `fallback: { from: "native-vm", why }` when the provider rule preferred native-vm and could not use it for this job.

A native-vm guest receipt carries `root` when the guest ran in a root filesystem built from an archive: `{ sha256, cache: "hit" }`, or `{ sha256, cache: "miss", buildMs }` when this run built the image. `sha256` is the archive's digest.

A `lost` outcome means that the provider confirmed the start and then vanished. An `unknown` outcome means that the job may have started. Fabric never replays either outcome automatically.

`Offer.freeMemoryMiB` is the smaller of remaining declared guest RAM and live host memory headroom. `Offer.freeGuestBudgetMiB` is the unreserved portion of the declared budget. The provider decides admission for each job.

### JSON value and output limits

A JSON value contains null, booleans, strings, finite numbers, dense arrays, and plain objects. An object prototype must be null or `Object.prototype`. Every property must be an own enumerable string-keyed data property. Arrays cannot have holes or extra properties. Nesting depth may not exceed 64. A value may contain at most 10,000 nodes.

Dictionaries have null prototypes, including nested objects returned by `validateAgainstSchema`. A missing key remains `undefined`, including `toString` and `constructor`. An own `__proto__` key remains data. Public open dictionaries use `Dictionary<T>`, equivalent to `Readonly<Partial<Record<string, T>>>`, so indexing has type `T | undefined` even with TypeScript's default indexed-access settings. This package also enables `noUncheckedIndexedAccess`.

String fields and string values contain at most 65,536 UTF-16 code units unless another limit applies. Dictionary keys contain at most 256 characters. Paths contain at most 4,096 characters and every filesystem segment contains at most 255 UTF-8 bytes. Capability IDs contain at most 128 characters. Schema property names contain at most 128 characters. Expose names contain at most 256 characters.

Filesystem paths must be well-formed Unicode in NFC. NFD and other non-NFC spellings are refused rather than normalized, because silently changing a name can select a different existing filesystem object; accepting both forms would make uniqueness dependent on filesystem normalization. Validation and uniqueness use the same canonical string. Mount destinations, manifest paths, guest working directories, and workspace paths all share these Unicode and UTF-8 segment checks.

Commands, arguments, environment keys, and environment values cannot contain NUL. An environment key also cannot contain `=`, because a process environment would split that name from its value. A value may contain `=`. Mount destinations collapse repeated slashes and lose their trailing slash. The normalized destination must be absolute and must not be `/`. It cannot contain a dot segment, a parent-directory segment, a comma, or NUL. Uniqueness checks use the normalized destination. Workspace child segments also reject commas and NUL. Exit codes are integers from 0 through 255.

A completed outcome captures at most `MAX_CAPTURED_OUTPUT_UNITS` UTF-16 code units from each output stream. The constant is 1,048,576. The `truncated` field records whether `captureOutput` discarded later output from either stream. Bytes and strings on one stream stay in append order: a string flushes any pending incomplete UTF-8 first, and those incomplete bytes become U+FFFD instead of combining with later bytes. A leading byte-order mark is kept as U+FEFF. Read complete output from `output` events instead of the captured fields.

```ts
const captured = captureOutput();
captured.append("stdout", outputChunk);
captured.append("stderr", errorChunk);
const outcome = { status: "done", exitCode: 0, receipt, ...captured.finish() };
```

### Job records on a peer session

A job travels on a pinned peer session. `@fabric/contract/peer` has the codecs. `encodePeerJobStart` writes the submission and `parsePeerJobReply` reads the provider's admitted or refused reply. The provider splits each record with `peerJobPieces` and encodes each frame with `encodePeerJobPieces`. A record carries a JSON status event, raw stdout or stderr bytes, or the outcome. An outcome larger than one frame spans several pieces. One `peerJobRecordReader()` per job reads the frames in order and joins the outcome.

A guest submission can set `stdin: true` and receive a `PeerJobWriter` through `PeerJobClient.submit`'s `onStdin` callback. Writes are ordered and borrow their bytes through acknowledgement. Multiple writes can be pending within a 1 MiB window, and a sole larger write is sliced across windows. EOF follows earlier writes. The provider checks the input sequence on the job stream. A native guest queues up to 32 frames of up to 32 KiB and acknowledges each sequence after writing its bytes to a stdin pipe capped at 64 KiB. Wasm uses kwtty subprocess pipes with a 256 KiB vsock window, a 16 KiB kwtty input buffer and the guest's Linux pipe. Cancelling or ending the job rejects pending writes with `JobStdinClosed`.

A job client must distinguish three endings. A received `done` outcome is `done`. A session that closes after the provider admitted the job is `lost`. One that closes before the admission reply is `unknown`. An invalid record or a receipt for another job or provider is a protocol error, not `lost`.

`readLines(body)` yields the decoded lines of an NDJSON body, such as root staging's RoCEv2 frames. Each line is capped at `MAX_JSON_BYTES` UTF-8 bytes while chunks are read. An oversized line throws instead of being buffered. CR is stripped only from a CRLF delimiter; a final bare CR is data.

### What the types enforce

Every discriminated union closes its arms: a field named on one arm is forbidden on the others, so a variable with a literal discriminant and another arm's field is not assignable. `GuestFilesystem` uses a brand so ordinary objects cannot satisfy it. `JsonSchema` is a discriminated union of the supported forms.

TypeScript still permits an unknown extra field on an object that reaches a type through a variable. The types cannot reject every extra field. Parse external data at the boundary. The parser rejects every field outside the contract.

## Capability schemas

A schema has one of these forms:

- `{ type: "object", properties, required, nullable }` describes named object properties. Each required name must occur in `properties`.
- `{ type: "string" | "number" | "integer" | "boolean", nullable }` describes a scalar value.
- `{ type: "array", items, nullable }` describes an array with one item schema.
- `{ enum: ["one", "two"], nullable }` describes a closed set of strings.

All other keywords are invalid. Descriptors contain at least one verb and one contract version, a positive safe integer.

Use `validateAgainstSchema(schema, value)` before a generic `invoke` call. It revalidates the schema and returns a `ParseResult` with the first invalid path. Invalid schema objects and input values never cause this function to throw. The schema arms are mutually exclusive in the TypeScript types.

## Workspace ownership

`workspaceOwners(views)` returns an owner for each unconflicted, ready workspace, `owner-unavailable` for a sole claimant that is not ready, and `ambiguous-owner` for several claimants. Every seen provider declares ownership through its view. An unreachable view can carry its `lastSeen` workspace list in `workspaces`; those claims still count. A provider never seen has no claims. Several claimants are ambiguous even when only one is ready. Other workspaces remain usable. The result and each of its entries are read-only.

## Release identity

`parseArtifactManifest` accepts schema version 1, a publisher, files, capabilities, and kernel digests. Each file has a normalized relative POSIX path, a SHA-256 digest, and a byte length. Paths are unique, and no file path can be a parent directory of another file path. A segment trie checks conflicts in linear total path space without storing cumulative prefixes. Zero-length files are allowed. Each capability uses the descriptor's ID grammar and maps to an expose name and one contract version. An expose starts with `./` and contains slash-separated segments of letters, digits, dots, dashes, and underscores. Dot and parent-directory segments are invalid. No other fields are accepted.

The manifest digest is the release identity because the manifest lists the digest of every file. `releaseNameFor(manifestDigest)` formats that identity as `fabric_<digest>`. A loader must refuse a known release name when the supplied manifest has a different digest.

`GuestFilesystem` is an opaque handle. Only the guest package can create or consume it. The contract never constructs or inspects a `GuestFilesystem` handle.

## Checks

Run `npm run typecheck` from the repository root. The type tests use required `@ts-expect-error` assertions. Run `node --test packages/contract/test/*.test.ts` for the runtime tests.
