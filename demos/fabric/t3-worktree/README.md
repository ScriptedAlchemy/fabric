# T3 clone, install and unit-test workload

Prepare the fixture once on Linux ARM64 with Node 26.13.1, Git, GNU coreutils, tar, curl and registry access. Point the first argument at a T3 repository containing the pinned commit. The destination must be new.

```sh
./prepare.sh /src/t3code /opt/t3
/opt/t3/run.sh /work/checkout-1 cold
/opt/t3/run.sh /work/checkout-1 warm
```

The cold job clones the complete pinned Git tree and installs the filtered `@t3tools/pstack` workspace from its frozen pnpm lockfile. Preparation verifies the lock's supply-chain policy online. The fixture keeps pnpm's verification record for that lock and policy, the Linux dependencies and the pinned pnpm executable. Each cold run copies the writable SQLite index into its own worktree. The seed can be mounted read-only and the timed jobs can run offline.

The two upstream Vite+ suites exercise the shipped pstack package and its role manifests. Every run verifies all 60 case names, statuses and counts before printing `T3_OK`. The warm job runs those tests again in the existing worktree. `T3_PHASE` reports milliseconds for cloning, installing, testing and total elapsed time. Give each concurrent job a distinct checkout. These results cover the two named suites only.

The [independent native worktree benchmark](../worktree-trial.md) uses this fixture for whole jobs on one provider per job. Its guest-independent files stay public; the quarantined two-member disk recipe moved to [the lab](../../../lab/demos/fabric/t3-worktree/README.md).
