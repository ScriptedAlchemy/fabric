# Developer image

This image holds pinned checkouts of Rspack and T3 Code with their tools, for the span in [A day with Fabric](../../docs/day-to-day.md). Build it with an ARM64 Docker client from the [mix base image](../../native/span/mix-work/README.md), which supplies Chromium, Node and system tools.

Prepare the image once. The build needs network access and stores both repositories, the Rust toolchain, browser and dependencies in the image. Leave room for the Docker build, the exported root and the provider disk cache.

```sh
context=$(mktemp -d)
git clone --revision=adef82d5ce8b676bf980cf019ca89b5c4a9ac973 --depth=1 https://github.com/web-infra-dev/rspack.git "$context/rspack"
git clone --revision=1aeee2d73bea54fbc15c2e31d7f5b6cb47174e5d --depth=1 https://github.com/pingdotgg/t3code.git "$context/t3code"
docker build --build-arg BASE=fabric-span-mix:real -f scripts/developer-mix/Dockerfile -t developer-mix:local "$context"
```

The image holds Rspack with its Rust toolchain, the T3 Code dependencies and Git history, and Chromium with the reader modules.

## Use it in a span

[`span/`](span) holds an image recipe and a script for one span across two providers. The script builds Rspack and runs three T3 Code test packages at once. [A day with Fabric](../../docs/day-to-day.md) has the commands and the measured times.

```sh
docker build -t dev:tools --build-arg BASE=developer-mix:local scripts/developer-mix/span
```

Copy `/work/rspack` and a T3 Code checkout with its dependencies to a directory on the origin host, add `span/check.sh` beside them and share that directory. The recipe moves the toolchains out of `/root` and adds a `pnpm` that picks the version each project pins.
