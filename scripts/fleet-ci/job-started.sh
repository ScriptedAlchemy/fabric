#!/bin/sh
set -eu
cd /home/runner
rm -f .credentials .credentials_rsaparams
exec /usr/local/bin/node /opt/fabric-ci/hook.mjs /opt/fabric-ci/policy
