# Spread jobs across machines

Build the checkout, then run the loopback smoke from the repository root.

```sh
node demos/fleet/smoke.mjs
```

Two providers take the first jobs. The smoke waits for both to fill their slots, enrolls a third provider while the batch is active, then checks that all three ran jobs and every digest matched. It prints the ordered `fabric batch --json` results and removes its temporary providers.

On enrolled machines, run `fabric ls` and submit work from any running member. See [enrollment](../fabric/MEMBERSHIP.md) for `fabric up`, invites, and `fabric join`.

```sh
fabric batch jobs.txt --deadline 30s
fabric run --preset fleet -- uname -sm
fabric bench fleet --rounds 3
```

A text line runs under the guest's `/bin/sh -c`. Empty lines and lines starting with `#` are skipped. A line starting with `{` is a JSON job object. Use `command` and optional `args`, `cwd`, `env`, `cpus`, `memoryMiB`, `input`, `timeoutMs`, and `backend`. A job can pin a provider by setting `"where":{"kind":"provider","id":"SHA256:…"}`.

The provider that admits a job picks its backend. It uses its own native VM when `fabric doctor` on that machine reports native-vm ready, and the Wasm guest otherwise. A job with a mount, or one that asks for less than 128 MiB, also runs in Wasm. A Wasm receipt then carries `"fallback":{"from":"native-vm","why":"…"}`. A job with `"backend":"wasm"` or `"backend":"native-vm"` never falls back. A provider that cannot run the pinned backend refuses the job before it starts.

```text
uname -sm
{"command":"/bin/sh","args":["-c","printf '%s\\n' \"$LABEL\""],"env":{"LABEL":"second job"},"cwd":"/tmp","cpus":2,"memoryMiB":256}
```

The batch deadline stops new submissions. It defaults to 60 seconds and accepts `ms`, `s`, or `m` units. Admitted jobs run under the provider's runtime limit or the job's shorter `timeoutMs`. Results stay in input order. Each job's status line and receipt is followed by its output, one line at a time, prefixed with `#N PROVIDER stdout | ` on stdout or `#N PROVIDER stderr | ` on stderr. The summary comes last. `--json` instead writes one job object per line with a zero-based `index`, followed by the summary. Lost and unknown jobs are final outcomes. Later jobs can use a new provider while the batch is still running.
