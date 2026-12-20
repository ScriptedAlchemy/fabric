# Run Linux CI in Fabric guests

The [fleet job](../../.github/workflows/unkernel.yml) runs the GitHub Actions listener, checkout and tests as an unprivileged user in a disposable Linux VM. A listener takes one job and exits. The next listener starts in a new VM. Fabric selects an eligible Linux provider from the existing enrollment. GitHub hosts the macOS jobs.

## Build and cache the image

On the submitting machine, build from a reviewed revision. The [Dockerfile](../../scripts/fleet-ci/Dockerfile) uses the public GitHub Actions runner and Ubuntu 24.04, with the Node, Go, Git and C tools this repository needs. See GitHub's [Ubuntu inventory](https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2404-Readme.md) for the full hosted tool list.

```sh
docker build -t fabric-ci:linux scripts/fleet-ci
image=$(docker image inspect --format '{{.Id}}' fabric-ci:linux)
```

Keep the image ID with the service definition. Fabric caches the exported image on the submitter and the read-only root on each provider that uses it. The writable layer, checkout and guest home are private to the VM. Rebuild after updating a tool or runner pin and switch the service to the new image ID. Never add a registration to a build context.

## Start a listener

1. [Register a repository runner](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/adding-self-hosted-runners) with the `fabric-fleet` label in a private directory outside the checkout. Keep its host service disabled. Only the guest may use this registration.
2. Use the submitting provider's existing `FABRIC_HOME`. Check `fabric status` for a Linux provider with native virtualization, direct guest networking, four free CPUs and enough memory for an 8 GiB guest. The workflow needs outbound access to GitHub and package registries. Direct networking can also reach private services accessible through that provider.
3. Run the following from a trusted installation. For x64, build the corresponding Linux image and pass `amd64` as the last argument. A service manager can restart the command after exit. Use one concurrent listener per registration.

```sh
scripts/fleet-ci/submit.sh "$HOME/actions-runner" "$image" arm64
```

Inside the VM, [startup](../../scripts/fleet-ci/start.sh) mounts the private work disk for temporary files, the checkout and the runner cache. It drops root privileges and sets `no_new_privs` before the [listener](../../scripts/fleet-ci/listen.sh) reads its registration. If the disk is missing, startup fails.

The [submitter](../../scripts/fleet-ci/submit.sh) sends only the three registration files over guest stdin. It never mounts the host checkout or a Docker socket. Keep the registration and Fabric identity private. The [job hook](../../scripts/fleet-ci/job-started.sh) removes the guest's registration credentials before any workflow step and checks the event against the [runner policy](../../scripts/fleet-ci/hook.mjs). Rotate the runner registration if a provider or guest is compromised.

The listener retires after 15 idle minutes so a 35-minute job fits inside the 59-minute VM lifetime. A waiting listener reserves the requested CPU and memory. The workflow admits same-repository pull requests and pushes or manual runs on main. Keep write access restricted to trusted contributors. Forks use GitHub-hosted checks.

The VM runs `npm test` and Go race tests for the Linux Span and Bazel agents. The hosted smoke jobs use the built kernel artifacts. Physical KVM, RDMA and two-machine probes need a separate trusted hardware run. CI has no host workspace approval.
