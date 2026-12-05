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

## Negotiation

```ts
import { negotiateContract } from "@fabric/contract";

negotiateContract([1, 2, 4], [2, 3, 4]);
// { ok: true, version: 4 }
```

An incompatibility reports whether `ours` or `theirs` has the older maximum contract version.

## Checks

Run `npm run typecheck` from the repository root. The type tests use required `@ts-expect-error` assertions. Run `node --test packages/contract/test/*.test.ts` for the runtime tests.
