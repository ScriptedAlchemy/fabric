#!/bin/bash
set -euo pipefail
registration=${1:?Pass the private directory of a stopped repository runner}
image=${2:?Pass the trusted runner image ID}
[[ $image =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "Expected a Docker image ID" >&2; exit 2; }
case "${3:-arm64}" in
  amd64|arm64) ;;
  *) echo "Expected amd64 or arm64" >&2; exit 2 ;;
esac
tar -C "$registration" -cf - .runner .credentials .credentials_rsaparams |
  fabric run --requires native,host=linux --no-project --network direct --stdin \
    --platform "linux/${3:-arm64}" --image "$image" --user 0:0 --cpus 4 --memory-mib 8192 --deadline 15m --timeout 59m \
    -- /opt/fabric-ci/start.sh
