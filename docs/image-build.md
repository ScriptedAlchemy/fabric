# Build a root image with a script, not a Dockerfile

`fabric image build` runs a JS recipe against a Docker base image and saves the result as a root tar for `fabric run --root`. There is no Dockerfile. See [images and roots](operators/images-and-roots.md) for `--image` and `--root` themselves.

## A recipe

`recipe.mjs`:

```js
export default {
  from: "ghcr.io/actions/actions-runner:2.321.0",
  inputs: { scripts: "./scripts" },
  async setup(image) {
    await image.install("git", "curl");
    await image.exec(["bash", `${image.inputs.scripts}/install-tool.sh`]);
  },
};
```

`from` is a container reference Docker can pull, such as a GHCR image. A GitHub-hosted runner label like `ubuntu-latest` is not a container reference and does not work here.

`inputs` names host paths to copy in during setup. Only the Git-tracked files under `./scripts` are copied, to `/fabric/inputs/scripts`. `image.inputs.scripts` is that path inside the container. `image.install(...)` finds the base image's package manager and installs the named packages. `image.exec([...])` takes an explicit argument list, never a shell string.

Build it:

```sh
fabric image build recipe.mjs --out tools.tar
```

On success Fabric prints the archive path, its SHA-256, its size and a ready command line, with `--user`, `--cwd` and one `--env` for each variable the base image's config sets:

```sh
fabric run --root tools.tar --user runner -- git --version
```

## From the SDK

```ts
import { createFabric } from "@fabric/cli/sdk";

await using fabric = createFabric();
const built = await fabric.buildImage(
  {
    from: "ghcr.io/actions/actions-runner:2.321.0",
    inputs: { scripts: "./scripts" },
    async setup(image) {
      await image.install("git", "curl");
      await image.exec(["bash", `${image.inputs.scripts}/install-tool.sh`]);
    },
  },
  { out: "tools.tar" },
);
console.log(built.archive, built.sha256, built.bytes, built.user, built.cwd, built.env);
```

`buildImage` from `@fabric/cli/sdk` runs standalone. `createFabric().buildImage(recipe, options)` is the same call bound to the client's lifetime signal and home.

## What setup can and cannot do

The recipe is a trusted JS module. It runs as you, on the build host, with Docker's own network. Only `fabric image build` imports it. `fabric run`, `--dry-run`, `prepare` and `fabric dev` never load a recipe file.

`setup` runs as root, whatever user the base image sets. The actions runner image sets `runner`, so pass `{ user: "runner" }` to `image.exec` for a step that must act as that user. The build container has Docker's network so installs can download. Guests booted from the finished tar stay isolated by default, the same as any other `fabric run --root` guest.

An input copies only the files Git tracks in that path, not everything on disk there. Before the tar is saved, `/fabric` and everything under it, including `/fabric/inputs`, is removed from the container. No input and no part of your project ends up in the output.

The tar is written to a hidden partial file beside `--out` and moved into place once it is complete. A failed or cancelled build leaves nothing at `--out`. `fabric image build` refuses an existing `--out` unless you pass `--replace`.

The saved tar is a filesystem, nothing more. It carries no default user, working directory or environment on its own. Pass `--user`, `--cwd` and `--env` to `fabric run --root` yourself, using the values the build printed if the base image set them.
