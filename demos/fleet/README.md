# Spread jobs across machines

The fleet schedules whole guest jobs on enrolled providers. Choose how to
submit the work based on what the commands need from each other.

- Use [Span](../span/README.md) for one command that starts parallel child
  processes. The command can wait for its children and read their output.
- Use [`fabric batch`](#submit-a-batch) for independent commands when you
  want each job’s output and exit status in submission order.
- Use [`fabric groups`](../../docs/reference.md#run-independent-commands-across-hosts)
  when jobs need private writable files and you want to publish their
  results together. For example, two test suites can write the same report
  path in separate guests without overwriting each other’s files.

Build the checkout, then run the loopback smoke from the repository root.

```sh
node demos/fleet/smoke.mjs
```

Two providers take the first jobs. The smoke waits for both to fill their slots, enrolls a third provider while the batch is active, then checks that all three ran jobs and every digest matched. It prints the ordered `fabric batch --json` results and removes its temporary providers.

## Submit a batch

On enrolled machines, run `fabric ls` and submit work from any running member. See [enrollment](../fabric/MEMBERSHIP.md) for `fabric up`, invites, and `fabric join`.

Save the [example jobs](#write-the-job-file) as `jobs.txt` before you run the batch.

```sh
fabric batch jobs.txt --deadline 30s
fabric run --no-project --preset fleet -- uname -sm
fabric bench fleet --rounds 3
```

## Compare one machine with two

Run the benchmark on an enrolled machine with its provider's `FABRIC_HOME`.
The benchmark uses every ready provider, so the fleet needs exactly two ready
providers on different physical machines. The provider with the most advertised
cores runs the one-machine baseline, with ties broken by name.

```sh
fabric bench fleet --backend native-vm --rounds 3 --out ./fleet-native
fabric bench fleet --backend wasm --rounds 3 --out ./fleet-wasm
```

Both providers need the selected backend and room for 256 MiB guests. The
baseline provider needs at least two cores. Each round runs the same 24 jobs
on one provider and across the fleet. Jobs alternate between one and two
vCPUs. Timing includes placement, admission, boot, execution and teardown.

Read `fleetComparison` in the saved JSON. When its status is `available`,
compare `one.medianMs` with `all.medianMs` and check `jobsByHost` for both arms.
The comparison is available only when every round is complete, every digest
matches, every job used the same backend and guest image, and each selected
host finished jobs in every distributed round. An `unavailable` comparison
gives the reason. The `network` field describes the selected hosts. It does
not show where jobs finished.

For a local correctness check, use the loopback smoke above. See the
[measured comparisons](../../docs/reference.md#one-machine-versus-two) for hardware results.

## Write the job file

A text line runs under the guest's `/bin/sh -c`. Empty lines and lines starting with `#` are skipped. A line starting with `{` is a JSON job object. Use `command` and optional `args`, `cwd`, `env`, `cpus`, `memoryMiB`, `input`, `timeoutMs`, and `backend`. A job can pin a provider by setting `"where":{"kind":"provider","id":"SHA256:…"}`.

By default, the provider uses a native VM when its probe passes and Wasm otherwise.
Guests below 128 MiB use Wasm. Both backends support mounted exports. A Wasm
receipt can include `"fallback":{"from":"native-vm","why":"…"}`. Setting
`"backend":"wasm"` or `"backend":"native-vm"` pins the backend. A provider
that cannot run it refuses the job before it starts.

```text
uname -sm
{"command":"/bin/sh","args":["-c","printf '%s\\n' \"$LABEL\""],"env":{"LABEL":"second job"},"cwd":"/tmp","cpus":2,"memoryMiB":256}
```

The batch deadline stops new submissions. It defaults to 60 seconds and accepts `ms`, `s`, or `m` units. Admitted jobs run under the provider's runtime limit or the job's shorter `timeoutMs`. Results stay in input order. Each job's status line and receipt is followed by its output, one line at a time, prefixed with `#N PROVIDER stdout | ` on stdout or `#N PROVIDER stderr | ` on stderr. The summary comes last. `--json` instead writes one job object per line with a zero-based `index`, followed by the summary. Lost and unknown jobs are final outcomes. Later jobs can use a new provider while the batch is still running.

## When a job waits for an image

For [groups that use a Docker image](../../docs/reference.md#run-independent-commands-across-hosts),
the provider needs a local copy of the image's root filesystem. Check `root.cache` in
the guest receipt. A value of `hit` means the provider reused a cached root.

Within one `fabric groups` or `fabric batch` run, Fabric prepares one uncached root
at a time per provider.
Another job can use a cached root or run without an image while preparation continues.
The provider must still have a free slot, enough cores, and
[enough memory](../fabric/MEMBERSHIP.md#guest-memory-admission).

Once the first root is ready, the next transfer can start while the first guest runs.
An unpinned job can also use another eligible provider. Separate submissions can compete
for the same provider. If it reports that preparation is busy, Fabric retries until
the root is ready or the queue deadline expires.
