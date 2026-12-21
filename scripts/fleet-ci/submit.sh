#!/bin/bash
set -euo pipefail
# The unit restarts after five seconds. A clean exit goes straight back to
# listening. Every other exit, including a refused start or a held registration,
# waits here first, so failures keep the earlier one-minute cadence. An explicit
# stop skips the wait: systemd's SIGINT only sets the flag, and the run ends.
backoff=55
stopping=
trap 'stopping=1' INT TERM
# shellcheck disable=SC2329 # Runs as the EXIT trap.
finish() {
  local code=$?
  trap - EXIT
  if (( code != 0 )) && [[ -z $stopping ]]; then sleep "$backoff" || true; fi
  exit "$code"
}
trap finish EXIT
registration=${1:?Pass the private directory of a stopped repository runner}
image=${2:?Pass the trusted runner image ID}
[[ $image =~ ^sha256:[0-9a-f]{64}$ ]] || { echo "Expected a Docker image ID" >&2; exit 2; }
case "${3:-arm64}" in
  amd64|arm64) ;;
  *) echo "Expected amd64 or arm64" >&2; exit 2 ;;
esac
# Only the submitter writes this report. Guest stderr cannot confirm an exit.
# An interrupted submitter may leave a live remote listener behind. Start the
# full guest lifetime at the first retry, even if the last report is old.
umask 077
report=$registration/.fabric-report
hold=$registration/.fabric-hold
if [[ -f "$report" ]]; then
  if [[ ! -f "$hold" ]]; then touch "$hold"; fi
  if [[ -z $(find "$hold" -mmin +59 -print) ]]; then
    echo "Previous listener exit unconfirmed. Waiting for its 59-minute guest limit before reusing the registration." >&2
    exit 1
  fi
fi
rm -f "$hold"
status=0
tar -C "$registration" -cf - .runner .credentials .credentials_rsaparams |
  fabric run --requires native,host=linux --no-project --network direct --stdin \
    --platform "linux/${3:-arm64}" --image "$image" --user 0:0 --cpus 4 --memory-mib 8192 --deadline 15m --timeout 59m \
    --report-fd 3 -- /opt/fabric-ci/start.sh 3>"$report" || status=$?
cat "$report" >&2
if (( status == 0 )) || [[ $(tail -n 1 "$report") =~ ^fabric:\ (exit\ [0-9]+|refused|queued)\ · ]]; then
  rm -f "$report"
fi
exit "$status"
