# One command across machines from a program

Use Span when one command already starts parallel processes. For example,
a build tool can launch several compiler processes and wait for them. Span
starts the build tool in the origin guest and can start eligible children on
other members. Each process stays where it starts. A single process with
many threads still runs in one guest.

## Try Span locally

[Build the checkout](../../docs/reference.md#build-from-source), then run the demo from the repository root.

```sh
node demos/span/smoke.mjs
```

The demo starts two providers on this machine and runs [`span.mjs`](span.mjs)
against the Node remote over HTTP. One shell launches 40 hash workers.
Look for three things in the output.

1. `40 digests verified` means the Node program checked each result independently.
2. A positive count beside `fleet-2` means the second guest started work.
   One run printed `fleet-2 1`. Both guests are on this machine, so this
   checks placement only.
3. `second command on the same guests` shows that the program reused the open
   span. The final report lists CPU time and process counts for each member.

The number of workers placed on the second guest varies. For short jobs,
starting a process remotely can cost more than running it on the origin.

The local demo requests up to five vCPUs per guest, capped at the host's
available CPU count. On a four-core runner, the two guests report four
vCPUs each. The `second command` line shows one guest's count because a program in a span sees
only its own guest. [Count the cores](../../docs/span.md#count-the-cores) shows
how to read both numbers from a receipt.

The program imports `unkernel_remote/span` through Module Federation.
`openSpan` uses native VM guests on ARM64 providers that offer them and Wasm
guests otherwise. It loads the agent from `span/` beside the remote and checks
it against `span/manifest.json`.

## Run across machines

For the CLI on two hosts, see [Run Span on two hosts](../../docs/span.md#open-a-span).
It covers the core count, a fan-out and the proof of where each worker ran.

For a program, follow these steps on an enrolled machine with a running provider:

1. Start `fabric open --no-browser`.
2. In another terminal, set `FABRIC_ORIGIN` to the printed URL without `/?guest`.
3. Keep the same `FABRIC_HOME` as the provider, and run the program:

```sh
node demos/span/span.mjs "$FABRIC_ORIGIN/node/mf-manifest.json"
```

| Variable | Sets |
| --- | --- |
| `PROVIDERS=alpha,beta` | The members. The first is the origin. |
| `BACKEND=native-vm` | The backend of every member |
| `SPAN_CPUS=4` | vCPUs per guest. The program defaults to five. |
| `JOBS`, `JOB_MIB` | The number of workers and the MiB each one hashes. The defaults are 40 and 4. |

A program needs a provider running on its own machine, because members are
submitted with that provider's enrollment. A browser page cannot open a span.

## When to use Groups instead

If two builds both write to `dist/` and need separate copies of the same
checkout, use [Groups with a private workspace](../../docs/reference.md#give-each-group-a-private-checkout).
Each group can have its own CPU and memory budget. Fabric checks the declared
outputs and publishes them together after all groups succeed.

If a compiler and linker need to exchange files during one build, keep the
build command in Span and mount the same [export](../../docs/tour.md#share-a-directory)
on every member. Processes can exchange files there. They cannot share a
memory address space across machines.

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

The local demo at the top of this page checks local behavior. Two providers
on one machine cannot pass the distributed benchmark's host check.

In the [one-to-three-machine experiment](../cluster/BENCHMARKS.md#automatic-span-placement-on-one-to-three-machines),
all three guests ran workers, yet the two-machine median was lower. That
experiment used 1 GiB per worker and recorded each worker's guest boot ID.
The 64 MiB example above uses the standard CLI.

See [measured comparisons](../../docs/reference.md#one-machine-versus-two),
[Span benchmark arms and timing](../../docs/reference.md#run-a-comparison) and the
[operator walkthroughs](../../docs/operators/README.md) for the other modes.
