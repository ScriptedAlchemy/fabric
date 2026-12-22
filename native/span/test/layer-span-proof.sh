#!/bin/bash
# The root command of a Span with two native members, whose names are the arguments. The writable export at /layers holds
# the launcher and the store, so the two guests share nothing else. Prints "ok NAME" for each check.
set -euo pipefail
first=${1:?member} second=${2:?member}
bad() { echo "not ok $1: ${2-}"; exit 1; }
same() { [ "$2" = "$3" ] || bad "$1" "got '$2', want '$3'"; echo "ok $1"; }
work=/layers/proof-$$; mkdir -p "$work/ci" "$work/store"; trap 'rm -rf "$work"' EXIT
date +%s%N > "$work/lock"
cat > "$work/ci/setup.sh" <<'S'
#!/bin/bash
sleep "${NAP:-3}"; cat lock > /made; touch -d @1000000000 /opt/dated; chown 1234:4321 /opt/dated; rm -rf /usr/share/doc
S
chmod 755 "$work/ci/setup.sh"
on() { local member=$1; shift; FABRIC_SPAN_TARGET=$member /layers/fabric-job --memory-mib 512 --user 0:0 --layers "$work/store" --base proof-image --project "$work" --setup ci/setup.sh --setup-file lock -- "$@" < /dev/null; }
see='cat /made; stat -c "%u %g %Y" /opt/dated; ls /usr/share/doc 2>/dev/null || echo gone; cat /proc/sys/kernel/random/boot_id >&2'

for n in 1 2 3 4; do member=$first; [ $((n % 2)) = 1 ] || member=$second; on "$member" sh -c "$see" > "$work/out$n" 2> "$work/log$n" & done; wait
same "two guests run one setup" "$(cat "$work"/log? | grep -c 'running ci/setup.sh')" 1
same "both start on its changes" "$(sort -u "$work"/out? | sort | tr '\n' '|')" "$(printf '%s\n' '1234 4321 1000000000' "$(cat "$work/lock")" gone | sort | tr '\n' '|')"
same "they are two guests" "$(grep -hE '^[0-9a-f-]{36}$' "$work"/log? | sort -u | wc -l)" 2
grep -h unpacked "$work"/log? | sed 's/^fabric-job: /ok /'

date +%s%N > "$work/lock"
on "$first" true 2> "$work/dying" & sleep 1.5
grep -q running "$work/dying" || bad "the first guest runs the setup" "$(cat "$work/dying")"
on "$second" cat /made > "$work/heir" 2> "$work/heir.log" & heir=$!; sleep 1
FABRIC_SPAN_TARGET=$first /bin/bash -c 'for p in /proc/[0-9]*; do grep -qs "__kee[p]" $p/cmdline && kill -9 ${p#/proc/}; done; true'
begin=$(date +%s); wait $heir || bad "the waiting guest" "$(cat "$work/heir.log")"
same "a guest takes over from one whose setup died" "$(cat "$work/heir") $(grep -c 'running ci/setup.sh' "$work/heir.log")" "$(cat "$work/lock") 1"
echo "ok it took $(($(date +%s) - begin)) s, the setup's own 3 s included"; wait || true
echo proven
