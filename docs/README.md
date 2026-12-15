# Fabric docs

Start with the page that matches what you want to do.

| You want to | Read |
| --- | --- |
| Install and find machines on your LAN | [Setup and pairing](setup.md) |
| Run a project, understand placement or reclaim disk space | [Project commands](project-commands.md) |
| Keep a guest running or fork its workspace | [Environments](environments.md) |
| Submit tasks, run actors or connect a coding agent | [TypeScript SDK](sdk.md) |
| Open the dashboard or load a module by provider name | [Federated control](federated-control.md) |
| See real projects build and test on two machines | [A day with Fabric](day-to-day.md) |
| Understand where a span runs each process | [Span](span.md) |
| Try every mode on one machine in ten minutes | [Tour](tour.md) |
| Set up one mode step by step, with cleanup | [Operator guides](operators/README.md) |
| Look up a flag, a receipt field or a benchmark method | [Reference](reference.md) |
| Compare one machine with two on recorded runs | [Benchmarks](../demos/cluster/BENCHMARKS.md) |

## Operator guides

| Guide | Covers |
| --- | --- |
| [Providers](operators/providers.md) | Enroll two machines with `fabric up` and `fabric join` |
| [Local guests](operators/local-guests.md) | `fabric run` on this machine |
| [Images and roots](operators/images-and-roots.md) | `fabric run --image` and `--root`, with a live mount |
| [Fleet jobs](operators/fleet-jobs.md) | `fabric run --preset fleet` and `fabric batch` |
| [Groups](operators/groups.md) | `fabric groups` with private checkouts and checked outputs |
| [Workspace shell](operators/workspace-shell.md) | `fabric shell` across worktrees |
| [Shares and snapshots](operators/share-and-snapshots.md) | `fabric share`, `--snapshot` and `fabric unshare` |
| [Browser guest](operators/browser.md) | `fabric open` |
| [Node and Module Federation](operators/node-and-federation.md) | `loadNodeRemote()`, a Module Federation host and pinned releases |
| [Application services](operators/application-services.md) | `@fabric/application` |
| [CPU online and snapshots](operators/cpu-and-snapshots.md) | `onlineCpu()` and `snapshot()` |
| [Shared memory](operators/shared-memory.md) | One memory region in several processes |
| [Diagnostics and benchmarks](operators/diagnostics-and-benchmarks.md) | `fabric doctor`, receipts and `fabric bench` |
