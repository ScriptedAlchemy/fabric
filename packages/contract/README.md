# `@fabric/contract`

This package defines Fabric's shared types and boundary parsers. It has no runtime dependencies.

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

The examples pass plain data. Each parser rejects unknown fields and invalid nested values.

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
  name: "spark-a",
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
  provider: { id: provider, name: "spark-a" },
  backend: { kind: "process", cost: "host-user", user: "operator" },
  timings: { queuedMs: 2, bootMs: 0, execMs: 50, stopMs: 1 },
  decided: { provider: "workspace-owner", backend: "provider-rule" },
  cwd: "/workspace/rspack",
});
```

A `lost` outcome means that the provider confirmed the start and then vanished. An `unknown` outcome means that the job may have started. Fabric never replays either outcome automatically.

`Offer.freeMemoryMiB` is aggregate available memory. The provider still decides admission for each job.

### Snapshot and value limits

Every structured parser reads one snapshot of its input. The snapshot contains arrays, binary input, and own enumerable data properties from plain objects. Getters, class instances, cycles, throwing proxies, and failed property reads produce a `ParseError`. Nesting depth may not exceed 64. A snapshot may contain at most 10,000 nodes.

Dictionaries have null prototypes. A missing key remains `undefined`, including `toString` and `constructor`. An own `__proto__` key remains data.

String fields and string values contain at most 65,536 UTF-16 code units unless a shorter identifier or path limit applies. Dictionary keys contain at most 256 characters. Paths contain at most 4,096 characters. Capability IDs contain at most 128 characters. Schema property names contain at most 128 characters. Expose names contain at most 256 characters.

Commands, arguments, environment keys, and environment values cannot contain NUL. Mount destinations are unique within a job. Exit codes are integers from 0 through 255.

### What the types enforce

The job and outcome types reject the named legacy fields through variables as well as fresh literals. `PlacedJob` and `GuestFilesystem` use brands, so ordinary objects cannot satisfy them. `JsonSchema` is a discriminated union of the supported forms.

TypeScript still permits an unknown extra field on an object that reaches a type through a variable. The types cannot reject every extra field. Parse external data at the boundary. The parser rejects every field outside the contract.

## Capability schemas

A schema has one of these forms:

- `{ type: "object", properties, required, nullable }` describes named object properties. Each required name must occur in `properties`.
- `{ type: "string" | "number" | "integer" | "boolean", nullable }` describes a scalar value.
- `{ type: "array", items, nullable }` describes an array with one item schema.
- `{ enum: ["one", "two"], nullable }` describes a closed set of strings.

All other keywords are invalid. Descriptors contain at least one verb and between 1 and 64 distinct positive safe-integer contract versions.

Use `validateAgainstSchema(schema, value)` before a generic `invoke` call. It returns a `ParseResult` with the first invalid input path.

## Placement and cancellation

`placeJob(job, providerId)` binds a job to one provider. A job pinned to another provider returns a `provider-mismatch` refusal. `RunCapability.run` accepts only the resulting `PlacedJob`.

Pass cancellation and event delivery in the second argument to `run`.

```ts
await run.run(placedJob, {
  signal: abortController.signal,
  onEvent: (event) => consume(event),
});
```

The signal is not part of the serializable job. `workspaceOwners(views)` returns an owner for each unconflicted workspace. A workspace claimed by multiple providers returns an `ambiguous-owner` refusal with every claimant. Other workspaces remain usable.

## Release identity

`parseArtifactManifest` accepts schema version 1, a publisher, files, capabilities, and kernel digests. Each file has a normalized relative path, a SHA-256 digest, and a byte length. Each capability maps its ID to an expose name and contract versions. No other fields are accepted.

The manifest digest is the release identity because the manifest lists the digest of every file. `releaseNameFor(manifestDigest)` formats that identity as `fabric_<digest>`. A loader must refuse a known release name when the supplied manifest has a different digest.

`FilesCapability.mount` returns an opaque `GuestFilesystem` handle. Only the guest package can create or consume that handle. The contract does not define filesystem methods.

## Negotiation

```ts
import { negotiateContract } from "@fabric/contract";

negotiateContract([1, 2, 4], [2, 3, 4]);
// { ok: true, version: 4 }
```

An incompatibility reports whether `ours` or `theirs` has the older maximum contract version. Each list may contain at most 64 distinct positive safe integers. Invalid lists return a `ParseError`.

## Checks

Run `npm run typecheck` from the repository root. The type tests use required `@ts-expect-error` assertions. Run `node --test packages/contract/test/*.test.ts` for the runtime tests.
