# User-page ownership checks on macOS

Build and run from the repository root with Node 26 and the subtree kernel toolchain.

```sh
scripts/build-kernel.sh --user-page-grants
node demos/fabric/user-page-grants.mjs
```

This opt-in kernel calls `userPageGrant(linearPageBase, access, memory)` after the AArch64 emulator validates a guest user page-table entry, before it installs a translation for that page. Access values 0, 1 and 2 mean read, write and instruction fetch. Returning true grants access for the lifetime of the cached translation. An asynchronous grant pauses the guest. A denied grant traps the VM before that translation is installed. Stock builds omit the import and the check. The experiment runs inline with a single vCPU and uses the matching SDK from the subtree.

To publish this kernel, set `UNKERNEL_KERNEL_FILE=build/unkernel-user-page-grants.wasm` and build the normal Federation remote. Rsbuild detects the grant import and bundles the matching subtree SDK for the remote's `./machine` expose. On a Node or browser host, the caller can establish access policy through the regular boot call.

```js
const machine = await federation.loadRemote("mac_guard/machine");
const vm = await machine.boot({
  userPageGrant: (page, access, memory) => owner.acquire(page, access, memory),
});
```

Here `owner.acquire` is the caller's policy. It must return true only after the requested bytes are available with the requested permission. Returning false ends this experimental guest. The hook can return a promise while obtaining a page over the network. The node and browser manifest trials both ran Linux `uname -sm` with grant checks enabled.

To exercise the wire path, start the [one-page HTTPS fixture](grant-store.mjs) on a Spark with its wired address, certificate, private key and owner-provided token file as arguments. It prints its ephemeral page URL and exits after one successful retrieval. Pass the kernel filename, page URL and matching token file to [the guest trial](user-page-grants.mjs). Trust the server certificate using the normal Node CA configuration.

The trial deposits one real 4 KiB guest instruction page while the guest is paused, zeros the local page, fetches and verifies the remote bytes, then allows the instruction fetch. Linux hashes 16 MiB of zeros successfully. A following write denial terminates the VM. On the Mac-to-Spark B run, the emulator called the hook 19,656 times for reads, 8,790 times for writes and 24,670 times for instruction fetches. These are translation fills across the trial. One page crossed the network in both directions.

This experiment cannot enforce whole-VM coherence. A live revocation needs every affected vCPU to quiesce and invalidate its cached translations and executable blocks before the previous host acknowledges the transfer. Guest-kernel direct memory access, physical page-table walks and host device accesses also need a common ownership mechanism. A distributed read-modify-write must remain exclusive until it completes. The Linux native pager still provides the current two-host guest implementation.
