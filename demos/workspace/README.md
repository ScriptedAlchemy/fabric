# Build in two worktrees from one shell

From a built checkout, run the loopback smoke. It starts two enrolled providers, grants the first provider access to the second, runs a native TypeScript build in each Git worktree, and checks the emitted files and digests before cleaning up.

```sh
node demos/workspace/smoke.mjs
```

The transcript comes from one `fabric shell` session.

```text
workspaces
cd /workspace/alpha
sh build.sh &
cd /workspace/beta
sh build.sh &
wait
exit
```

On your own machines, [enroll the two providers and approve the caller](../fabric/workspace-shell.md). Each machine declares its own directory with `--workspace NAME=DIR`. Commands run as the owner machine's OS user. The shell keeps its working directory and job list. Variables and files stay with the processes and machines that create them.

Run the offline 24-job queue on two loopback providers from the checkout.

```sh
npm exec -- fabric bench workspace --local-providers 2 --rounds 3
```

For two machines, claim one checkout per provider and select them with `--workspace alpha --workspace beta`. Keep both checkouts at the same revision with dependencies installed. The first is the baseline. Cold builds use fresh output directories and warm builds reuse compiler state after an edit. The record identifies where it ran and checks equal outputs between placements.
