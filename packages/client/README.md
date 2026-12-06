# `@fabric/client`

Provider connections, pools, batches, workspace and filesystem clients, and remote loading. The repository [README](../../README.md) covers the package as a whole.

## Independent batches

`runIndependent(providers, jobs, { signal })` checks supported job options before probing or dispatching. A completed batch returns one settled result per job in input order. It reserves each provider's advertised CPU capacity and slots while a job runs. When the provider advertises `freeMemoryMiB`, it also reserves the job's declared RAM, including the provider's default when `memoryMiB` is omitted. Older providers without this field retain their existing admission behavior.

A provider can run out of capacity between its probe and the submission. The batch retries elsewhere only when `connect().run()` confirms a capacity refusal before acceptance. It retires that stale provider offer, so retries are bounded by the selected providers. A disconnected accepted run, an uncertain submission, or an unmarked error is returned as a failure without replaying the command. Providers discovered while other jobs run remain available for a refused job.

The batch signal cancels discovery and active work. Each job can also supply its own signal; a queued job cancelled this way never starts. Cancellation of a running job still waits for that provider's run call to settle.

## Verified releases

`fabricRemotes({ cache, pins })` is a Module Federation runtime plugin for a Node host. It runs code from another machine's release only after verifying the bytes against a pin the caller supplies.

- A pin names a publisher and the sha256 digest of the release's `artifact-manifest.json`. `adopt(directory)` refuses a release whose manifest digest is not pinned. It also refuses a release whose files do not match the manifest, whose capabilities share no contract version with the consumer, or whose federation chunks, shared-module chunks included, are not all listed in the manifest. No release code runs before these checks pass.
- Adoption copies the release's executable files into `cache/<digest>/`. Each file is written under a temporary name and linked into place, so concurrent adopters agree and a crash leaves no partial file. The cache must be a directory only its owner can use. Every directory above it must be owned by the current user or root, and one that others can write needs the sticky bit.
- The container entry is run from the verified bytes. It can require Node built-in modules and nothing else. Every chunk the container's own runtime loads later comes through a plugin on that runtime that serves it from the verified cache. That includes lazy chunks and shared-module chunks. A remote the release itself names is refused. A file that is missing or changed is refused with `ReleaseRefused`: nothing is fetched from the network, and unverified bytes are never evaluated.
- Each release container gets its own share scope, so it uses its own shared modules and never another provider's.
- The gate acts only on releases it adopted. Other remotes on the same host load as they would without it.

### What this does not do

- **No publisher signatures.** The publisher in a pin is compared with the `publisher` field of the release's own artifact manifest. Anyone can write that field, so it adds nothing on its own. The digest is the real pin.
- **No browser path.** Web builds load remotes with the ordinary Module Federation runtime and go through none of these checks. A release loaded in a browser is unverified.
- **No discovery.** The caller supplies the release directory and the pin. Nothing here finds, downloads, updates or revokes releases.
- **No sandbox.** A pinned release runs with the full authority of the Node process. Pinning decides which code runs. It does not limit what that code can do. The guarantee covers the loading Fabric does for a release (its entry, its chunks and its shared modules all come from verified bytes or are refused). It does not hold against the release itself: pinned code can switch off its own container's fetch hook, or call `fetch` and `eval` directly, and then run bytes nobody verified. Pin only publishers whose code you would run as yourself.

