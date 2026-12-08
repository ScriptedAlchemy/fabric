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

The examples pass plain data. Each parser rejects unknown fields and invalid nested values. `MountGrant` and `JobEvent` have the same value and JSON parser pairs as the other top-level wire documents. A `JobEvent` output chunk is `{ "base64": "..." }`, never an in-process `Uint8Array`.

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
  contracts: { "fabric.run": [1, 2] },
  backends: [],
  unavailable: [{ kind: "wasm", why: "No kernel is installed.", fix: "Install a release." }],
  limits: { cores: 20, capacitySlots: 4, maxGuestMemoryMiB: 8192, maxSeconds: 3600 },
  workspaces: ["rspack"],
});

parseOffer({ provider, freeCores: 12, freeSlots: 2, freeMemoryMiB: 4096, at: Date.now() });

parseCapabilityDescriptor({
  id: "acme.snapshots",
  contracts: [1],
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

### Streaming capability responses

`CapabilityResponse.body` is an `AsyncIterable<Uint8Array>`. A client can read a response before it ends. The response's `lines()` method yields decoded lines. Use the exported `readLines(response.body)` helper to implement that method. Each frame is capped at `MAX_JSON_BYTES` UTF-8 bytes while chunks are read. An oversized frame throws instead of being buffered. CR is stripped only from a CRLF delimiter; a final bare CR is data.

A job client must distinguish three stream endings. A received `done` outcome is `done`. A disconnect after a valid `accepted` event for the expected job and provider is `lost`. A disconnect before that acceptance is `unknown`. A malformed frame or acceptance for another job or provider is a protocol error, not `lost`.

### What the types enforce

The job and outcome types reject the named legacy fields through variables as well as fresh literals. Every discriminated union closes its arms: a field named on one arm is forbidden on the others, so a variable with a literal discriminant and another arm's field is not assignable. `PlacedJob` classes have private identity, so a spread cannot satisfy the type, and dispatch also checks the issued object's private placement record. `GuestFilesystem` uses a brand so ordinary objects cannot satisfy it. `JsonSchema` is a discriminated union of the supported forms.

TypeScript still permits an unknown extra field on an object that reaches a type through a variable. The types cannot reject every extra field. Parse external data at the boundary. The parser rejects every field outside the contract.

## Capability schemas

A schema has one of these forms:

- `{ type: "object", properties, required, nullable }` describes named object properties. Each required name must occur in `properties`.
- `{ type: "string" | "number" | "integer" | "boolean", nullable }` describes a scalar value.
- `{ type: "array", items, nullable }` describes an array with one item schema.
- `{ enum: ["one", "two"], nullable }` describes a closed set of strings.

All other keywords are invalid. Descriptors contain at least one verb and between 1 and 64 distinct positive safe-integer contract versions.

Use `validateAgainstSchema(schema, value)` before a generic `invoke` call. It revalidates the schema and returns a `ParseResult` with the first invalid path. Invalid schema objects and input values never cause this function to throw. The schema arms are mutually exclusive in the TypeScript types.

## Placement and cancellation

`placeJob(job, providerId)` binds a guest job to one provider. A job pinned to another provider returns a `provider-mismatch` refusal. Every `PlacedJob` carries the selected `provider`. `RunCapability.run` accepts only the resulting `PlacedJob`.

Process placement requires `placeJob(job, providerId, workspaceOwners(views))`. It refuses a missing owner with `no-owner`, multiple owners with `ambiguous-owner`, a sole claimant that is not ready for `fabric.run` with `owner-unavailable`, and a different owner with `provider-mismatch`. Ownership evidence is an issued read-only object. A hand-built or copied map is not accepted.

Every `RunCapability` implementation must call `assertPlacedFor(placed, providerId)` at dispatch. Placement authority lives in private module state keyed by the issued object. The assertion checks that identity and the current provider, isolation, and process working directory. Spreading or reconstructing a placed job loses its authority.

Pass cancellation and event delivery in the second argument to `run`.

```ts
await run.run(placedJob, {
  signal: abortController.signal,
  onEvent: (event) => consume(event),
});
```

The signal is not part of the serializable job. `workspaceOwners(views)` returns an owner for each unconflicted, ready workspace. Every seen provider declares ownership through ready, code-untrusted, and incompatible views. An unreachable view can carry its `lastSeen` workspace list in `workspaces`; those claims still count. A provider never seen has no claims. Multiple claimants are ambiguous even when only one is ready. Other workspaces remain usable.

## Release identity

`parseArtifactManifest` accepts schema version 1, a publisher, files, capabilities, and kernel digests. Each file has a normalized relative POSIX path, a SHA-256 digest, and a byte length. Paths are unique, and no file path can be a parent directory of another file path. A segment trie checks conflicts in linear total path space without storing cumulative prefixes. Zero-length files are allowed. Each capability uses the descriptor's ID grammar and maps to an expose name and contract versions. An expose starts with `./` and contains slash-separated segments of letters, digits, dots, dashes, and underscores. Dot and parent-directory segments are invalid. No other fields are accepted.

The manifest digest is the release identity because the manifest lists the digest of every file. `releaseNameFor(manifestDigest)` formats that identity as `fabric_<digest>`. A loader must refuse a known release name when the supplied manifest has a different digest.

`FilesCapability.mount` returns an opaque `GuestFilesystem` handle. Only the guest package can create or consume that handle. The contract never constructs or inspects a `GuestFilesystem` handle.

## Negotiation

```ts
import { negotiateContract } from "@fabric/contract";

negotiateContract([1, 2, 4], [2, 3, 4]);
// { ok: true, version: 4 }
```

An incompatibility reports whether `ours` or `theirs` has the older maximum contract version. Each list may contain at most 64 distinct positive safe integers. Invalid lists return a `ParseError`.

## Checks

Run `npm run typecheck` from the repository root. The type tests use required `@ts-expect-error` assertions. Run `node --test packages/contract/test/*.test.ts` for the runtime tests.
