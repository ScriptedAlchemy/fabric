# Fabric docs

Choose the page that matches the task.

| You want to | Read |
| --- | --- |
| Install and find machines on your LAN | [Setup and pairing](setup.md) |
| Pick the right command for everyday work and see where your files go | [Everyday development](../README.md#everyday-development) |
| Run a project command, follow a detached job or reclaim disk space | [Project commands](project-commands.md) |
| Keep a shell open in your checkout, work on a PR branch or run checks beside it | [Environments](environments.md) |
| Run on ARM64, x86-64, a Linux or Mac host, macOS tools or CUDA | [Choose a machine](placement.md) |
| Request a Mac build from a Linux VM or Span | [Host functions](host-calls.md) |
| Import functions that run on another machine | [Machines](machines.md) |
| Submit tasks, run actors or connect a coding agent | [TypeScript SDK](sdk.md) |
| Publish a command from one file and call it from another machine | [Remote tasks](remote-tasks.md) |
| Load a repo's tools on demand, add a runtime plugin or call a service on a provider | [Module Federation](module-federation.md) |
| Publish test-selection rules and run the selected checks in guests | [Federated checks](operators/federated-checks.md) |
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
| [T3 Code actions](operators/t3-code.md) | `fabric dev` and `fabric env check` from a T3 Code thread |
| [Shares and snapshots](operators/share-and-snapshots.md) | `fabric share`, `--snapshot` and `fabric unshare` |
| [Browser guest](operators/browser.md) | `fabric open` |
| [Node and Module Federation](operators/node-and-federation.md) | `loadNodeRemote()`, a Module Federation host and pinned releases |
| [Application services](operators/application-services.md) | `@fabric/application` |
| [CPU online and snapshots](operators/cpu-and-snapshots.md) | `onlineCpu()` and `snapshot()` |
| [Shared memory](operators/shared-memory.md) | One memory region in several processes |
| [Diagnostics and benchmarks](operators/diagnostics-and-benchmarks.md) | `fabric doctor`, receipts and `fabric bench` |
