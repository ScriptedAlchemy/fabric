# Share a live directory or a fixed snapshot

The machine that owns a directory exports it with `fabric share`. A guest on an allowed provider mounts it with a grant the exporter issues for that job alone. Joining a fabric grants no files. Choose the kind of export by what the jobs must see:

| Export | Command | Guests see | Use it for |
| --- | --- | --- | --- |
| Live | `fabric share DIR --as NAME` | The directory as it changes, read-write unless `--mode ro` | Source you edit, and outputs |
| Snapshot | `fabric share DIR --as NAME --snapshot` | A private read-only copy that each guest may cache | Inputs that every job must see the same, such as installed dependencies |

The session below ran on December 14, 2026, at Fabric `19ec728b`. Alpha on `node-alpha` exported a checkout of [T3 Code](https://github.com/pingdotgg/t3code) at `1aeee2d7` with dependencies installed, and guests on beta, `node-beta`, mounted it. It is a functional check, so this page gives no times.

You need two [enrolled providers](providers.md#enroll-a-second-machine) and three terminals on alpha. `fabric share` stays in the foreground until you stop it, so each export gets its own terminal. Submit jobs from terminal 1, and wait for each share to print `Mount grants are issued` before you use it.

## Export the checkout live

In terminal 2, export `~/src` to every member, with 10 seconds for each grant to bind:

```sh
fabric share "$HOME/src" --as src --allow-all-members --ttl 10s
```

It printed `Exporting /home/you/src as "src" from SHA256:d98a…6d54, read-write.` and then the `Mount grants are issued to every member` line. In terminal 1, work in a new private directory. Make a marker file with a name `mktemp` picks, so it replaces nothing in the checkout. Then write a batch job pinned to beta, so the mount crosses machines, that reads the marker twice, 11 seconds apart:

```sh
work=$(mktemp -d "$HOME/fabric-share.XXXXXX") && cd "$work" &&
mark=$(mktemp "$HOME/src/t3code/node_modules/fabric-check.XXXXXX") && chmod 644 "$mark" &&
m=${mark##*/} &&
printf 'installed at 1\n' > "$mark" && {
	BETA_ID=$(fabric ls | awk '$1 == "beta" {print $3}')
	job() { printf '{"command":"/bin/sh","args":["-ec","%s"],"backend":"native-vm","memoryMiB":256,"mounts":[%s],"where":{"kind":"provider","id":"%s"}}\n' "$1" "$2" "$BETA_ID"; }
	live='{"export":"src","at":"/work","mode":"ro"}'
	job "cat /work/t3code/node_modules/$m; ls /work/t3code/node_modules/.pnpm | wc -l; sleep 11; cat /work/t3code/node_modules/$m" "$live" >live.jsonl
	fabric batch live.jsonl --deadline 60s || echo "batch exit $?"
}
```

The guest on beta printed `installed at 1`, `2047` and `installed at 1`, and the batch exited 0. The recorded session named its marker `install-check.txt`. The 10 seconds bound when the job could attach the mount, so the mounted job kept reading after them. Each new job gets a new grant. The receipt listed the mount over RoCEv2.

## Publish a snapshot

Keep the source unchanged until the snapshot ID appears, because the copy is not atomic against writes. In terminal 3:

```sh
fabric share "$HOME/src/t3code/node_modules" --as deps --snapshot --allow-all-members --ttl 24h
```

```text
Exporting /home/you/src/t3code/node_modules as "deps" from SHA256:d98a…6d54, read-only.
Mount this snapshot with --mount deps@ad8cc810-cbb1-4462-8f60-f8db73e1e0e1:/guest/path.
```

In terminal 1, set `SNAP` to your ID. A write to the snapshot fails. Then change the source and read both exports:

```sh
SNAP=ad8cc810-cbb1-4462-8f60-f8db73e1e0e1
snap='{"export":"deps","at":"/deps","mode":"ro","snapshot":"'"$SNAP"'"}'
job "cat /deps/$m; ls /deps/.pnpm | wc -l; echo x > /deps/x" "$snap" >snap.jsonl
fabric batch snap.jsonl --deadline 60s || echo "batch exit $?"
printf 'installed at 2\n' > "$mark"
{ job "cat /work/t3code/node_modules/$m" "$live"; job "cat /deps/$m" "$snap"; } >both.jsonl
fabric batch both.jsonl --deadline 60s || echo "batch exit $?"
```

```text
#1 beta stdout | installed at 1
#1 beta stdout | 2047
#1 beta stderr | /bin/sh: can't create /deps/x: Read-only file system
batch exit 1
#1 beta stdout | installed at 2
#2 beta stdout | installed at 1
```

The block shows the output lines and leaves out the status, receipt and summary lines. The live export showed the edit and the snapshot kept the original. The receipt of a snapshot job names its ID.

## Publish new bytes

A name serves one snapshot at a time. `fabric unshare deps` printed `Stopped exporting "deps".` and ended the share in terminal 3. The same share command run again there printed a new ID. `both.jsonl` still named the old one, so its second job was refused while the live job still read:

```text
#2 refused · mount-denied · Snapshot ID does not match export deps
```

After `SNAP` was set to the new ID, rerunning the `snap=` line and the line that writes `both.jsonl` gave two jobs that both printed `installed at 2`.

## Withdraw and clean up

Run `fabric unshare NAME` for each export you started, and only those. Each share command exits, and a later job that names the export is refused before it starts, `#1 refused · mount-denied · unknown export src`. The provider deletes a snapshot's copy when its share ends and reclaims copies a crash left on its next start. `fabric revoke ID` on the seed removes a whole provider. Remove the marker and the directory with the job files:

```sh
cd && rm -r "$mark" "$work"
```

`fabric run --preset fleet` and `fabric span` take the same exports as `--mount src:/work:ro` or `--mount deps@ID:/deps`. `--ttl` is 10 minutes by default and 24 hours at most. The [filesystem provider](../../demos/fabric/workspace-shell.md#share-files-with-browser-and-node-guests) serves a directory to Node and browser guests without enrollment.
