# Run jobs on the fleet

The fleet places each job in one guest on a ready provider with room. That provider can be the one you submit from.

| Use | For |
| --- | --- |
| `fabric run --preset fleet` | One command |
| `fabric batch FILE` | A list of independent commands |

The fleet never splits one job across machines. For one command whose children spread out, use [Span](../span.md#open-a-span).

## What you need

The [two-provider lab](providers.md#start-a-two-provider-lab-on-one-machine) running, or enrolled providers on several machines. Run every command below in the lab directory, in terminal 3.

## Run one command on any provider

```sh
FABRIC_HOME=$PWD/.a fabric run --preset fleet -- uname -sm
```

An ARM64 guest prints `Linux aarch64`. The receipt on stderr names the provider that ran the job and the backend. In the lab that provider is alpha or beta.

- The provider uses its native VM when its probe passes and the job asks for at least 128 MiB. Otherwise the job runs in Wasm, and the receipt carries `fallback` with the reason.
- `--cpus`, `--memory-mib`, `--stdin`, `--timeout`, `--image` and `--root` work as they do [locally](local-guests.md#size-the-guest-pass-input-and-set-limits).
- `--deadline` sets how long the job waits for a provider with room, 60 seconds by default.

## Submit a batch

Create a job file with one guest shell command per line:

```sh
printf 'uname -sm\necho hello from the fleet\nprintf fabric | sha256sum\n' > jobs.txt
FABRIC_HOME=$PWD/.a fabric batch jobs.txt --deadline 30s
```

When every job has finished, the batch prints each job's status line in input order, followed by its output. Each output line carries the job number, the provider and the stream. The summary comes last:

```text
#1 exit 0 · alpha · native-vm · receipt {…}
#1 alpha stdout | Linux aarch64
#2 exit 0 · beta · native-vm · receipt {…}
#2 beta stdout | hello from the fleet
#3 exit 0 · alpha · native-vm · receipt {…}
#3 alpha stdout | ad2a542c84c7060f1f2ec92f6f7d2d675cf1fc8b47e0c75071d86380efabbb53  -
3 done, 0 failed, 0 queued · 0.65 s
```

- Which provider takes each job varies, and so does the time.
- On a provider without a native VM, the status line says `wasm`.
- The command exits 0 only when every job succeeded.
- `--json` writes one JSON object per job, with its stdout and stderr, and a summary as JSON Lines.

## Write JSON jobs

A line that starts with `{` is a JSON job. It sets the command, its sizing and where it runs:

```text
{"command":"/bin/sh","args":["-c","printf '%s\\n' \"$LABEL\""],"env":{"LABEL":"second job"},"cwd":"/tmp","cpus":2,"memoryMiB":256}
{"command":"/bin/sh","args":["-c","uname -m"],"backend":"wasm"}
{"command":"/bin/sha256sum","args":["/work/input.bin"],"mounts":[{"export":"fixtures","at":"/work","mode":"ro"}]}
```

- `"backend":"wasm"` or `"backend":"native-vm"` pins the backend. A provider that cannot run it refuses the job before it starts.
- `"where":{"kind":"provider","id":"SHA256:…"}` pins one provider.
- `mounts` needs a [shared export](share-and-snapshots.md). Without it, the third line is refused with `mount-denied`.

[The full job file format](../../demos/fleet/README.md#write-the-job-file)

## Read a failed or waiting job

| Status | Meaning | What to do |
| --- | --- | --- |
| `exit N` | The command ran and exited with status N | Read its output lines |
| `killed SIGNAL` | The command ended on a signal | Check `timeoutMs` and `--timeout` |
| `queued · …` | No provider had room before the deadline | The reason names the short resource. Raise `--deadline` or lower the job's size |
| `refused · …` | No ready provider may run it, such as `mount-denied` | Grant the export, or pin a provider that offers the backend |
| `lost · …` or `unknown · …` | The run or its submission was interrupted | Resubmit it yourself. Fabric never replays a job |

## Stop and clean up

Press Ctrl-C to cancel a run or a batch. Fabric cancels the jobs it started and places nothing further. Each guest stops when its job ends.

## Go further

- `node demos/fleet/smoke.mjs` runs a batch on loopback providers and enrolls a third provider mid-batch. [Fleet demo](../../demos/fleet/README.md)
- `EnrolledProviderPool` from `@fabric/client` schedules the same jobs from a program. [Client package notes](../../packages/client/README.md#run-jobs-on-enrolled-providers)
- [Compare one machine with two](diagnostics-and-benchmarks.md#compare-machines) with `fabric bench fleet`.
