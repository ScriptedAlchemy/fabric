# Run independent jobs on whichever machine has room

The fleet places each job in its own guest on a ready provider with room. The provider can be the submitting machine. Use `fabric run --preset fleet` for one command and `fabric batch FILE` for a list. Use Fleet when jobs share no processes, such as one test package per job. The fleet never splits a job. A test runner and its workers stay in one guest. Pick [Span](../span.md) when one command's processes should spread. Pick [Groups](groups.md) when each job needs a private checkout copy.

The session below ran on December 14, 2026, at Fabric `19ec728b`, on two GX10s: alpha on `node-alpha` and beta on `node-beta`. It tested [T3 Code](https://github.com/pingdotgg/t3code) at `1aeee2d7` with its dependencies installed. It is a functional check, so this page gives no times.

## What you need

- Two [enrolled providers](providers.md#enroll-a-second-machine). This session started each with `--no-announce --memory-floor-mib 20480 --memory-budget-mib 4096 --work-disk-mib 2048 --max-jobs 2`, so each ran at most two of these guests at once and the rest waited.
- Docker on the machine where you submit `--image` jobs.
- The checkout shared as an export. In a second terminal on alpha, run the share and leave it in the foreground. Submit nothing until it prints `Mount grants are issued to every member`:

```sh
fabric share "$HOME/src" --as src --allow-all-members
```

## Test ten packages at once

In your first terminal, in bash, start one fleet job per package. Each job writes its logs to a new private directory, and the loop checks every exit status:

```bash
work=$(mktemp -d "$HOME/fabric-fleet.XXXXXX") && cd "$work" && {
	image='docker.io/library/node:24.23-trixie@sha256:7d914ef53d195fe50cf52f47cf5c3db456b81979a83ebee005f89c88ec2a63e6'
	pids=()
	for pkg in contracts provider-acp provider-core provider-muse provider-pi source-control-github \
			source-control-gitlab source-control-azure-devops provider-acp-registry provider-cursor; do
		( fabric run --preset fleet --image "$image" --mount src:/work --cwd "/work/t3code/packages/$pkg" --cpus 4 --memory-mib 2048 \
				--deadline 30m --timeout 15m --env NO_COLOR=1 -- ../../node_modules/.bin/vp test run --config ../../vite.config.ts --dir . --maxWorkers 2 \
				>"$pkg.out" 2>"$pkg.err"
			code=$?; echo "$pkg exit $code"; exit "$code" ) &
		pids+=("$!")
	done
	failed=0
	for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
	echo "failed=$failed"
	grep -h 'Tests ' ./*.out
	test "$failed" = 0
}
```

Every job printed `exit 0`, in the order they finished. If any job fails, its line shows its exit status, the loop prints `failed=1` and the block's status is 1, whatever `grep` finds. The ten `Tests` lines added up to 1,257 passing tests, from 58 in `provider-muse` to 239 in `source-control-github`. The recorded run also printed each guest's boot ID and disks before its tests.

- Alpha ran four jobs and beta ran six. A replay at `cd324051` on December 14 split them five and five. Each job's last line in `PKG.err` names its provider. The split depends on which provider has room, so yours will differ.
- Each job booted its own guest with its own boot ID. Its `/tmp` and home stayed on that guest's disk. Only `/work` is shared, so pick jobs that do not write the same files.
- Beta's receipts list a `mount` transfer at `/work` over RoCEv2. Alpha's mounts stayed local.
- One job on each provider reported `"cache":"miss"` and carried the image's root there. The other eight reported `"cache":"hit"`.
- `--deadline` covers the wait for capacity, root transfer and image construction on the provider. A run with a root archive or container image defaults to 15 minutes. Stock guests and batches default to 60 seconds. `--timeout` starts when the guest is admitted.

## Submit a batch

A batch file holds one command per line. A line that starts with `{` is a JSON job. Both lines below run in the stock guest, which has BusyBox and no Node:

```sh
cat >batch.txt <<'EOF'
node --version
{"command":"/bin/sh","args":["-ec","ls /work/t3code/packages/contracts/src/*.test.ts | wc -l"],"mounts":[{"export":"src","at":"/work","mode":"ro"}]}
EOF
fabric batch batch.txt --deadline 120s >batch.out 2>batch.err || echo "batch exit $?"
cat batch.out batch.err
```

```text
batch exit 1
#1 exit 127 · beta · native-vm · receipt {…}
#2 exit 0 · alpha · native-vm · receipt {…}
#2 alpha stdout | 25
1 done, 1 failed, 0 queued · …
#1 beta stderr | /bin/sh: node: not found
```

The batch prints results in input order and exits 0 only when every job succeeds. The providers in your run may differ. `--json` writes one object per job and a summary. `fabric batch` has no `--image` option, so its jobs run in the stock guest. Use `fabric run --preset fleet --image` for your toolchain. In a JSON job, `"backend"` pins `wasm` or `native-vm`, and `"where":{"kind":"provider","id":"SHA256:…"}` pins a provider. [Job file format](../../demos/fleet/README.md#write-the-job-file)

| Status | Means | Do |
| --- | --- | --- |
| `exit N` | The command ran and exited with N | Read its output |
| `queued · …` | The deadline expired before admission. The reason identifies a capacity limit or unfinished root preparation. | Allow more time with `--deadline` for a first upload. For capacity limits, check `fabric status` or shrink the job. |
| `refused · …` | No provider may run it, such as `mount-denied` | Grant the export or pin a provider |
| `lost · …` | The provider admitted the job, then the connection ended. The job may have run | Check what the job writes before you resubmit it. Resubmit only a job that is safe to run twice. Fabric never replays a job |
| `unknown · …` | The connection ended during submission. The job may have run | The same as `lost` |

## Stop and clean up

Ctrl-C cancels a run or a batch, and Fabric places nothing further. When the jobs have ended, press Ctrl-C in the terminal where you started the share. Then remove the directory with the logs and the batch files:

```sh
cd && rm -r "$work"
```

## Use providers from another enrollment

If you have more than one Fabric home on this machine, you can let isolated jobs use specific providers from another home. Each home needs a running provider. Create `~/.fabric/fleets.json` with owner-only permissions (`chmod 600`). Replace the path and provider ID below with the absolute path of your other home and an enrolled provider ID.

```json
{
  "homes": [
    {
      "home": "/absolute/path/to/other/.fabric",
      "providers": ["SHA256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"]
    }
  ]
}
```

Run `fabric status` to check the combined list. Fabric counts each provider ID once. Use `--on` with an ID if two providers share a name. Use `--local` to stay on this machine.

With extra homes configured, `fabric run --no-project uname -sm` checks which providers can fit the job. Fabric weighs network time against the delay it expects from CPU contention. Network time includes two offer refreshes, the provider response, and estimated input transfer time. The idle CPU estimate cannot exceed the unreserved cores. A short command can stay on a busy LAN machine. A longer command can justify the trip to a more distant machine with idle cores.

Fabric estimates execution time from the median of up to five recent successful runs of the same command and settings on a single fleet guest. It assumes 100 ms for a new workload or a command with `--stdin`. This estimate only affects placement.

Live projects, mounts, direct guest networking and Span stay on the primary enrollment. Setting `FABRIC_HOME` limits selection to that home.

A provider listening on all IPv4 interfaces advertises its LAN and its verified Tailscale address. An explicit IP bind advertises only that address. When the local Tailscale client confirms the bound IP, Fabric uses the tailnet prefix even if the interface reports `/32`. A tailnet-only provider can then reach a peer that advertises both networks without a host map.

Run `fabric route PROVIDER` on each machine to check both directions. A provider that runs a project must also reach the machine that exports the files. UDP discovery replies contain only a public ID and an address hint.

The optional `tailnet` field maps enrolled provider IDs to Tailscale host names. Fabric can use an online peer's address when the name has a unique match. The provider still has to authenticate with its enrolled key. Fabric reads Tailscale status without changing your DNS settings. A tailnet address is an extra route beside the provider's enrolled address. If that name no longer resolves to one online peer, Fabric keeps the enrolled routes. The enrollment, grants and saved membership stay as they were.

If the enrolled address itself is on the tailnet, losing Tailscale can hide that provider from `fabric status`. Check the affected home with `FABRIC_HOME=/path/to/home fabric status`. Use `tailscale ping HOST` to check reachability and key expiry. Restore connectivity before issuing any new invite. A provider with saved membership can reconnect with its existing identity.
