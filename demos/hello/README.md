# Hello, Fabric

After `npm ci`, build the kernel with `scripts/build-kernel.sh` and run `npm run build`.

```sh
npm run demo:hello
```

For a standalone run, copy this demo’s `package.json` to an empty project and
install the Fabric [release tarballs](../../RELEASING.md#make-the-tarballs):

```sh
npm install /absolute/path/to/release/*.tgz
npm start
```

The demo runs `fabric run --no-project uname -a`. Linux prints its kernel version to stdout. Pass `--report-fd 3` with descriptor 3 open to capture a JSON receipt with the backend, cost, image digest, and CPU and memory observations from the guest. Native receipts hash the verified image manifest. Wasm receipts hash the decoded kernel bytes. Native execution time includes the guest's CPU and memory probe.

The receipt identifies a provider for this invocation only. Descriptor 3 takes every report line, so workload stdout and stderr stay separate. Without it, stderr ends with one exit line such as `fabric: exit 0 · my-mac native-vm · 0.4 s · fabric explain caea9fbc`.

Run `npm exec -- fabric run --preset portable -- uname -a` to choose Wasm. Run `npm exec -- fabric doctor` to check the local build, native helper, and image. A native image in another checkout can be selected with `FABRIC_NATIVE_IMAGE_DIR`.

Run `npm run test:hello` after building to smoke-test the workspace CLI.
