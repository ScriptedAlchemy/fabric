#!/usr/bin/env bash
# Run `docker build` with these arguments, or the same build with buildah where
# there is no Docker, as in a Fabric CI job. Both give the same bytes. A job has
# one user ID to give the build, so files that belong to another user in a base
# image become that user's.
set -euo pipefail
if docker version > /dev/null 2>&1; then exec docker build "$@"; fi
for tool in buildah crun; do
  command -v "$tool" > /dev/null || { echo "Building an image needs Docker, or buildah, crun and netavark. This machine has no $tool. A CI runner without it has an outdated runner image." >&2; exit 1; }
done
storage="$(mktemp -d "${TMPDIR:-/tmp}/fabric-image-build.XXXXXX")"
buildah=(buildah --root "$storage/root" --runroot "$storage/run" --storage-driver overlay --storage-opt overlay.ignore_chown_errors=true)
trap '"${buildah[@]}" unshare rm -rf "$storage/root" "$storage/run"; rm -rf "$storage"' EXIT
"${buildah[@]}" build --isolation rootless --network host --format docker --layers=false "$@"
