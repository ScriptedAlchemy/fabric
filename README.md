# Unkernel runner lab

This lab tests whether [Unkernel](https://github.com/pithings/unkernel/tree/v0.3.0-261130-3ef745b) can run Linux commands from Node.js on a developer machine and on x86-64 and ARM64 GitHub-hosted Ubuntu runners.

Unkernel compiles the Linux kernel to WebAssembly. An emulator linked into that kernel runs ARM64 Linux programs. The guest kernel handles system calls, scheduling, and filesystems. GitHub Actions launches Node as a regular job step, and Node boots the guest. Running the GitHub Actions runner application inside the guest is a separate experiment.

## Run locally

With Node.js 24 or later:

```sh
npm ci --ignore-scripts
npm test
```

The tests boot both the bundled base system and a pinned Alpine image, inline and in a Node worker thread. They verify the guest OS and architecture, a guest filesystem write, stdout, stderr, and a nonzero exit status. The first Alpine run downloads a release image on the host and verifies its checksum. The guests run with networking disabled and no host directory mounts.

The [GitHub Actions workflow](.github/workflows/unkernel.yml) runs the same tests on `ubuntu-24.04` (x86-64) and `ubuntu-24.04-arm` (ARM64) with Node.js 24, on pushes to `main` and on manual dispatch. Both hosts boot the same pinned Alpine ARM64 guest image through Unkernel's ARM64 emulator.

## Move a persistent guest disk

The manual [disk handoff workflow](.github/workflows/disk-handoff.yml) writes a file in Alpine on an x86-64 host, shuts the guest down, and transfers its ext4 data disk to an ARM64 host. A fresh Alpine guest reads the file there. The workflow deletes the temporary transfer artifact after the check.
