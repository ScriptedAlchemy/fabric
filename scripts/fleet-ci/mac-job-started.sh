#!/bin/sh
# Runs before the job's first step.
set -eu
cd "$(dirname "$0")"
rm -f .credentials .credentials_rsaparams .runner
exec "$FABRIC_CI_NODE" hook.mjs policy
