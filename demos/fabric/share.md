# Share a directory with a guest

Build the Node and browser remotes. Run the local share demo.

```sh
node demos/fabric/share.mjs
```

The demo calls `runShareCommand()` with a fixture authorizer. The invocation is `fabric share DIR --as fixtures`. It prints the export URL and the SHA-256 of the input read by both guests. Native `cat` reads the guest-written bytes from the original directory. Chromium renames the file and appends to it. A fresh Node guest remounts with its still-valid grant, reads that result, and appends another line that Chromium reads back.

`npm exec -- fabric share DIR` exports the directory from the enrolled provider already running on this machine. It stays until interrupted or `fabric unshare NAME`. Each mount uses a grant that provider issues for one export, one recipient, one job, one mode, and one expiry, and the recipient's TLS key has to present it. Membership does not grant file access. `runShareCommand(args, options)` is the fixture path this demo uses, with an authorizer that exists only in this process.

The demo's job adapter and both guest runtimes run on one host. The listener binds to `127.0.0.1`. The owner must approve an export, a recipient provider, a job, a mode, and an expiration time. An approved job presents its grant and authenticates through the job adapter on each file operation. A read-only grant permits reads and rejects file and metadata changes. The filesystem client rejects a read-only change and an expired grant before it sends a request. File handles belong to the grant that opened them.

Reconnecting in the demo starts a fresh guest and reopens the file by path. The demo checks sequential appends. Treat locks as guest-local and use separate output paths for concurrent writers. Process jobs run directly as the workspace owner's OS user and have no guest mount. The share adapter uses the Wasm guest mount interface.

Record the loopback mount measurement after the Node remote is built.

```sh
npm exec -- fabric bench mount --rounds 3 --out DIR
```

Each round copies and hashes a 1 MiB file through the mount. The host reads the output and verifies its digest. Schema-2 records include every run, the kernel SHA-256, host identity, and load. This measures one host over loopback. It gives no estimate for transfer between machines or over HTTPS.
