#!/bin/bash
set -euo pipefail
umask 077
unset ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT
export FABRIC_SPAN=local DOTNET_EnableDiagnostics=0
private=/tmp
if [[ ${1-} == --span ]]; then
  private=/span-local
  shift
fi
runner=$(mktemp -d "$private/runner.XXXXXXXX")
cd "$runner"
cp -R /opt/runner/bin .
ln -s /opt/runner/externals .
export HOME="$runner" TMPDIR="$runner"
if [[ ${1-} == --probe ]]; then
  ./bin/Runner.Listener --version
  printf 'origin %s\n' "$(cat /proc/sys/kernel/random/boot_id)"
  if [[ $private == /span-local ]]; then
    peer=$(cd /tmp && env -i PATH="$PATH" FABRIC_SPAN=remote /bin/cat /proc/sys/kernel/random/boot_id </dev/null)
    [[ $peer != "$(cat /proc/sys/kernel/random/boot_id)" ]]
    printf 'peer %s\n' "$peer"
  fi
  exit 0
fi
IFS= read -r ACTIONS_RUNNER_INPUT_JITCONFIG
[[ -n $ACTIONS_RUNNER_INPUT_JITCONFIG ]]
export ACTIONS_RUNNER_INPUT_JITCONFIG
exec ./bin/Runner.Listener run </dev/null
