# Keep service state with application services

`@fabric/application` opens long-lived JavaScript services from verified Module Federation releases and keeps their state between calls. A service runs in a host you register: the local process, a worker thread, an HTTP server or an enrolled provider. You choose the host for each service.

## Application service or provider?

Both are long-running, and they do different jobs.

| | Application service | Provider |
| --- | --- | --- |
| Started by | Your program, through `createApplicationFabric` | `fabric up`, `fabric join` or `fabric service install` |
| Runs | A capability from a pinned release, as JavaScript in a host process | Guest jobs, workspace commands and mounts for one machine |
| State | Kept in the host process across calls | None between jobs. Each job boots a fresh guest |
| Placement | The host you name, beside a resource or with another service | The fleet picks a provider with room |
| Admission | No CPU or RAM admission | CPU, declared RAM, live headroom and `--max-jobs` |
| Survives | Until its owner closes it or the host process exits. No restart recovery | Restarts with its saved membership. `fabric service` restarts it after a failure |
| Lost calls | Never replayed | Lost jobs are never replayed |
| Authorization | Host authorization, separate from enrollment | Invite, approval and share grants |

A provider can also host application services. See [Host services on a provider](#host-services-on-a-provider).

## Run the counter demo

You need Node.js 24.20 or newer and a checkout. The demo needs no kernel, Docker, hypervisor or provider. From the checkout root:

```sh
npm ci --ignore-scripts
npm run demo:application
```

The demo builds and seals two releases. It opens a counter, adds 4 and then 3, and checks that a second service reads 7. It repeats the checks through a worker thread and an authenticated HTTP server on loopback, reattaches an HTTP observer, adopts the second release and tears the services down in dependency order. It prints:

```text
Application fabric passed: local objects, worker calls, HTTP loopback reattachment, pinned releases, and dependency teardown.
```

All three hosts run on this machine. The demo checks composition and lifetime. It is not a multi-machine result. [What each check proves](../../demos/application/README.md)

## Host services on a provider

Pass `--application-host MODULE` to `fabric up` or `fabric join`. The module exports `startPeerApplication`, which returns a host and the set of provider IDs approved to use it. Each approved member can use every operation on that host. The provider owns the host and disposes it when the provider stops.

```sh
fabric up --fabric-name lab --name alpha --application-host ./app-host.mjs
```

Here `./app-host.mjs` is your module. Approve only the provider IDs that need the services. Requests and replies each fit in a 64 KiB frame. After a provider restart, create a new connection and attach again. [Enrolled peers](../../packages/application/README.md#enrolled-peers)

## Stop and clean up

The demo removes its temporary releases, caches, worker and listener. In your own program, `handle.close()` ends a service you created, `handle.detach()` ends only an observer and `app.dispose()` closes the services that coordinator created, dependents first. [Ownership, cancellation and cleanup](../../packages/application/README.md#ownership-cancellation-and-cleanup)

## Go further

- [Define a capability and place services](../../packages/application/README.md).
- [Pack the application runtime without kernels](../../RELEASING.md#application-packages-without-kernels).
- `npm run test:application` runs the lifecycle and transport tests and the demo.
