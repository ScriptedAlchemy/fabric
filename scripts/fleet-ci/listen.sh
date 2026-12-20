#!/bin/bash
set -euo pipefail
cd /home/runner
umask 077
tar -xf - .runner .credentials .credentials_rsaparams
umask 022
export ACTIONS_RUNNER_HOOK_JOB_STARTED=/opt/fabric-ci/job-started.sh
(
  sleep 15m
  if [[ -e .credentials_rsaparams ]]; then kill -INT "$$"; fi
) </dev/null >/dev/null 2>&1 &
exec bin/Runner.Listener run --once
