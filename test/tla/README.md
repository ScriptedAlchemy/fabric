# TLA-ts verification models

These are standalone TLA-ts specifications for stateful Fabric algorithms. They are
`.tla.ts` files, not `node:test` tests: `scripts/test.mjs` selects `*.test.*`, and the
root `tsc -b` build includes package sources/tests rather than `test/tla`. Run them
with TLA-ts through `npm run test:tla`, which uses the pinned local `tla@0.0.24`
package installed in `test/tla`. Keeping TLA-ts in its own package avoids its
`@typescript/old` dependency shadowing the repository's TypeScript 7 `tsc` binary.
The runner is opt-in and is not part of `pretest`, `npm test`, or CI by default
because the full bounded search takes several minutes.

```sh
npm ci --prefix test/tla
npm run test:tla
npm run test:tla -- test/tla/placement.tla.ts
# one model directly, using the same pinned executable/options:
node test/tla/node_modules/tla/dist/cli.js test/tla/placement.tla.ts -noTE -workers 1
```

The runner passes `-noTE -workers 1` to every model and `-strictThrows` to
`locks-records.tla.ts`. `-noTE` suppresses trace exploration files; each model also
runs from a temporary working directory so any generated artifact is isolated from
the checkout. A failing model prints its TLA-ts output (including the numbered state
trace) and exits with TLA-ts's status.

## Models

### Directly imported implementation code

These models import and execute the real TypeScript implementation. TLA-ts parses
the model and imported module directly; the root TypeScript build does not typecheck
these specification files.

- `placement.tla.ts` — `workspaceOwners` in `packages/contract/src/placement.ts`.
  Bounds: three view slots, providers `a`/`b`, ready/unreachable/absent views, and
  workspace lists including `["w"]`, `["w","x"]`, `["x"]`, duplicates, and omitted
  `workspaces`. Checks exact owner classification, ambiguity, and no duplicate
  provider IDs. `WorkspaceOwners` freezing is not part of the model.
- `admissions-direct.tla.ts` — `LeaseAdmissions` in `packages/peer/src/lease.ts`.
  Bounds: time/deadline `0..3`, at most three `record()` calls. Checks admitted,
  expired, and late counts plus the observation fields. Refusal observation keeps
  the refusal with the maximum deadline; equal deadlines retain the first encountered
  refusal. Native `record_admission` in `native/peer-link/engine.c` uses
  `!refused.time` as a zero-time sentinel, so a native refusal at time `0` can be
  replaced by a later refusal. This model checks the TypeScript behavior; neither
  implementation is changed.
- `lease-direct.tla.ts` — `MembershipLease` and `LeaseAdmissions` in
  `packages/peer/src/lease.ts`. Bounds: clock `0..5`, initial deadline `3`, renewal
  deadlines `1..5`, view present/absent, up to three admissions. Checks that expired,
  closed, or revoked leases never admit and `check()` throws; renewals never shorten
  a deadline; aborted leases never revive or move their deadline; an older missing
  view does not revoke a renewed live lease.
- `lane-memory.tla.ts` — `LaneMemory` in `packages/peer/src/lane-memory.ts`.
  Bounds: floor `1 MiB`, available `1..4 MiB` or unknown, lane sizes `1..2 MiB`,
  clock `0..2`, two persistent slots plus a concurrent probe. Checks exact
  admission-time pending/headroom accounting, no overcommit against the sampled host
  memory, registration/release effects, and repeated `registered()` calls. Host
  availability is an external sample that may change between calls.

### Hand-written behavioral models

TLA-ts cannot execute host APIs used by the remaining implementations. These models
mirror the named source functions and are clearly separated from the direct checks.

- `bind-model.tla.ts`, `refresh-model.tla.ts` — `MembershipLeases` in
  `packages/peer/src/lease.ts`. Direct import fails because TLA-ts does not provide
  `setInterval`; the models split async promise boundaries into atomic actions so
  abort/close/load/refresh interleavings are explored. Bounds: clock `0..4`,
  view lifetime four ticks, one/two lease identities, bounded concurrent refreshes,
  view success/failure/late arrival, and refresh throttling. Checks bind install
  guards, fixed/deadline rules, snapshot-limited renewal, failed/late refresh
  behavior, and that older views cannot revive revoked leases or replace newer
  expiries. The timer object itself and host scheduling are not modeled.
- `file-grant-store.tla.ts` — `FileGrantStore` in
  `packages/provider/src/file-grant-store.ts`. Direct import fails on `clearTimeout`.
  Models the map and binary min-heap logic plus cleanup as an explicit action;
  timer scheduling is omitted. Bounds: keys `a`/`b`/`c`, deadlines `1..3`, clock
  `0..4` including backwards moves. Checks map/heap consistency, earliest root,
  replacement/deletion/clear, and cleanup removing only expired grants. The 256-entry
  cleanup batch limit is not reached at these bounds.
- `proofs-digest.tla.ts`, `proofs-images.tla.ts`, `proofs-combined.tla.ts` —
  `Proofs.check` in `packages/bench/src/derive.ts`. Direct import fails on
  `node:crypto`. `proofs-digest` covers the work-digest map; `proofs-images` covers
  per-`(provider,backend)` image keys and same-phase insertion/conflict; the combined
  model fixes the key to `p`/`wasm` and work to `w` to cover image-conflict
  precedence over work conflicts, preservation of earlier image insertions, and work
  state remaining unchanged on image failure. Cross-key image separation and the
  combined multi-key case are not in the combined model.
- `locks-claims.tla.ts`, `locks-records.tla.ts` — `ExportFileLocks` in
  `packages/provider/src/file-locks.ts`. Direct import fails on `node:process` pulled
  in through `file-descriptors.ts`; the class is also not exported. Claims and record
  tables are modeled separately (they are independent maps). Claims bounds: mounts
  `m1`/`m2`, caches `1`/`2`, four holders `a1,a2,b1,b2`; checks exclusivity,
  cleanup, and transitions. Records bounds: owners `a`/`b`, handles `h1`/`h2`,
  `procId` fixed to `1`, starts `0|1`, lengths `0|1` (`0` infinity), lock types
  `0|1|2`, record cap `3`; checks no conflicting locks, exact query results, and
  transition assertions under `-strictThrows`.

## Limits

Bounded success establishes safety only within the documented finite bounds and
interleavings, not for all possible inputs. These models check safety properties;
they do not establish liveness, fairness, or deadlock freedom. Host timers, actual
filesystem ordering, network I/O, and promise scheduler timing are abstracted where
noted. Direct-import limitations are TLA-ts host runtime limits, not implementation
violations.
