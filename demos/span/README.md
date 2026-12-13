# One command across machines from a program

[`span.mjs`](span.mjs) is a Node program that imports `unkernel_remote/span` from the Fabric remote, as
[the consumer demo](../consumer/README.md) imports `unkernel_remote/machine`. It opens a span of one guest per
provider with five vCPUs each and runs one command that starts 40 hashing jobs as separate processes. The origin
guest can place eligible child processes on other members. The program checks every digest,
prints how many jobs started on each other member and runs a second command on the same booted guests. Then it
closes the span and prints each member's report.

The demo checks where the processes of a supervised command run. For repeated cold and steady
measurements, use [`fabric bench span`](#compare-one-machine-with-two).

Build the checkout, then run the loopback smoke from the repository root.

```sh
node demos/span/smoke.mjs
```

The smoke starts two providers on this machine, serves the remotes over HTTP and runs the program against the Node
remote's manifest URL. It leaves the backend to `openSpan`, which uses native VM guests on an ARM64 provider that
offers them and Wasm guests otherwise. The program loads the span agent from `span/` beside the remote and checks it against
`span/manifest.json`.

On an enrolled machine with a running provider, start `fabric open --no-browser`.
In another terminal, set `FABRIC_ORIGIN` to the printed URL without `/?guest`.
Keep the same `FABRIC_HOME` as the provider.

```sh
node demos/span/span.mjs "$FABRIC_ORIGIN/node/mf-manifest.json"
```

`PROVIDERS=alpha,beta` selects members, and the first is the origin. `BACKEND=native-vm` pins the backend.
`JOBS` and `JOB_MIB` set the work size. A program needs a provider running on its own machine, because
members are submitted with that provider's enrollment. A browser page cannot open a span.

## Compare one machine with two

Use two [enrolled providers](../fabric/MEMBERSHIP.md) on distinct physical
machines, for example `alpha` and `beta`. Keep the same backend and work size
throughout. Native Span members require ARM64 guests and the built Span agent.
The matched wide control runs one ten-vCPU, 2048 MiB guest on `alpha`, so that
host needs those resources even though the distributed arm uses five vCPUs and
1024 MiB on each machine.

```sh
fabric bench span --workload hash --backend native-vm \
  --provider alpha --provider beta --cpus 5 --memory-mib 1024 \
  --job-mib 64 --rounds 3 --matched-controls --out ./span-native
```

The default hash workload runs 80 digest-checked jobs and verifies their output files. `--matched-controls` adds
one-member cold controls and persistent first and steady commands. The ordinary `one` arm is one five-vCPU guest
on `alpha`. `supervised` uses one Span member with the same per-guest size. `supervised-wide` uses one member with
the aggregate ten vCPUs and 2048 MiB. `span` uses five vCPUs and 1024 MiB on each of two members. Compare `span`
with `supervised` to add capacity or with `supervised-wide` to hold total resources fixed.

The ordinary one-guest work interval runs from the client's booted event until the
client receives the job result, so it can include command startup. Its wall time
runs from submission through receipt collection. The cold supervised controls
start after all Span members are ready and time the first command. Persistent
comparisons open one Span, run a first command and then a steady command, and
report those phases separately. Unless you pass `--no-warmup`, the benchmark
warms each arm once. Compare the medians and ranges in the saved record.

Open the `span-*.json` record in `./span-native`. Check `complete`, the
`comparisons` rows and the host load before and after each run. Verify that
`physicalHosts[].id` identifies two different machines and every output hash
matches. Check that both machines did useful work on each command, including
the second command in a persistent run. For the mixed workload, inspect
per-job placement. A probe alone cannot qualify a distributed result.

The loopback smoke at the top of this page checks local behavior. Two providers
on one machine cannot pass the distributed benchmark's host check.

See [measured comparisons](../../README.md#one-machine-versus-two) and
[Span controls and timing](../../README.md#one-command-across-guests).
