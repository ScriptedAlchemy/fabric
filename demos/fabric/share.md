# Share a directory with a guest

Build the Node and browser remotes. Then run the share demo from the checkout.

```sh
node demos/fabric/share.mjs
```

The demo starts with `fabric share DIR --as fixtures` through `runShareCommand()`. It prints the export URL and the SHA-256 of the input read by both guests. Native `cat` reads the guest-written bytes from the original directory. Chromium renames the file and appends to it. A fresh Node guest remounts with its still-valid grant, reads that result, and appends another line that Chromium reads back.

The demo's job adapter and both guest runtimes run on one host. The listener binds to `127.0.0.1`. The owner must approve an export, a recipient provider, a job, a mode, and an expiration time. An approved job presents its grant and authenticates through the job adapter on each file operation. A read-only grant permits reads and rejects file and metadata changes. File handles belong to the grant that opened them.

Reconnecting in the demo starts a fresh guest and reopens the file by path. The demo checks sequential appends. Treat locks as guest-local and use separate output paths for concurrent writers. Process jobs run directly as the workspace owner’s OS user and have no guest mount. The share adapter uses the Wasm guest mount interface.

Run the local mount measurement after building the Node remote.

```sh
node packages/bench/src/mount-cli.ts --rounds 3
```

Each round copies and hashes a 1 MiB file through the mount. The host reads the output and verifies its digest. Schema-2 records include every run, kernel SHA-256, host identity, and load. This measures one host over loopback. It gives no estimate for transfer between machines or over HTTPS.

The public CLI router and enrolled-member job adapter are separate integration work. The one-command demo uses an in-process fixture for that adapter.
