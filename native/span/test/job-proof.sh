#!/bin/bash
# Runs in a native guest as root, with the span agent installed as fabric-job. Two jobs run side by side, and the second
# tries to reach the first one's secret. Prints "ok NAME" for each check.
set -euo pipefail
job=${1:?path of the launcher}
ok() { echo "ok $1"; }
bad() { echo "not ok $1: ${2-}"; exit 1; }
printf '%s' +memory > /sys/fs/cgroup/cgroup.subtree_control; printf '%s' +pids > /sys/fs/cgroup/cgroup.subtree_control
# Start the launcher in a cgroup of its own, as a span member does.
start() { local c; c=$(mktemp -d /sys/fs/cgroup/proof-XXXXXX); (echo "$c" > /tmp/last-cgroup; echo "$BASHPID" > "$c/cgroup.procs"; exec "$job" "$@"); }
same() { [ "$2" = "$3" ] || bad "$1" "got '$2', want '$3'"; ok "$1"; }

same status "$(start --user runner -- sh -c 'exit 7' > /dev/null 2>&1; echo $?)" 7
same "a missing command" "$(start --user runner -- /no/such > /dev/null 2>&1; echo $?)" 127
same "death by signal" "$(start --user runner -- sh -c 'kill -TERM $$' > /dev/null 2>&1; echo $?)" 143
same "root when asked for" "$(start --user 0:0 -- sh -c 'id -u; echo x > /etc/proof; cat /etc/proof; ls /dev | grep -c ^vd' | tr '\n' ' ')$(ls /etc/proof 2>/dev/null)" '0 x 0 '
same identity "$(start --user runner -- sh -c 'id -u; pwd; echo $HOME; grep -c . /proc/self/cgroup; sed -n "s/^NoNewPrivs:[[:space:]]*//p;s/^CapEff:[[:space:]]*//p" /proc/self/status; ulimit -n' | tr '\n' ' ')" \
  "$(id -u runner) $(getent passwd runner | cut -d: -f6) $(getent passwd runner | cut -d: -f6) 1 0000000000000000 1 65536 "
same stdin "$(printf 'through a pipe' | start --user runner -- cat)" 'through a pipe'

# The secret is where a CI job has one: a file at home, a file in /tmp, /dev/shm, the environment and an argument.
home=$(getent passwd runner | cut -d: -f6); mkfifo /span-local/ready /span-local/release; chmod 666 /span-local/ready /span-local/release
exec 5<> /span-local/release 6<> /span-local/ready
SECRET=environment-canary-7f3 start --user runner -- sh -c 'echo file-canary-7f3 > ~/.credentials; cp ~/.credentials /tmp/token; cp ~/.credentials /var/tmp/token; cp ~/.credentials /dev/shm/token; chmod 666 /tmp/token; echo up >&6; read x <&5; cat ~/.credentials' argument-canary-7f3 > /tmp/victim.out &
victim=$!; read -r _ <&6
cat > /usr/local/bin/spy <<'S'
#!/bin/bash
exec 2>/dev/null
for p in /proc/[0-9]*; do tr '\0' '\n' < $p/environ; tr '\0' '\n' < $p/cmdline; cat $p/root/tmp/token; ls -A $p/root/span-local | sed "s/^/listed /"; done
cat ~/.credentials /tmp/token /var/tmp/token /dev/shm/token
find / -xdev -name token -o -xdev -name .credentials | xargs -r cat
grep -rs canary-7f3 /span-local /tmp /var/tmp /dev/shm /home /run
for d in /dev/vd* /sys/block/vd*; do head -c 1M $d; done
mount -t ext4 /dev/vdb /tmp; unshare -Ur mount -t ext4 /dev/vdb /tmp; ls -A /tmp/fabric-jobs | sed "s/^/listed /"
nsenter -t 1 -m ls /; kill -9 -1; ipcs -a
echo "saw $(ls -d /proc/[0-9]* | wc -l) processes"
S
chmod 755 /usr/local/bin/spy
start --user runner --bind /usr/local/bin/spy:/spy:ro -- /spy > /tmp/spy.out || true
grep -q '^saw [1-9]' /tmp/spy.out || bad "the spy did not run"
! grep -a 'canary-7f3' /tmp/spy.out || bad "another job's secret" "$(grep -a canary-7f3 /tmp/spy.out | head -3)"
ok "another job's secret stays unreadable"
! grep -a '^listed ' /tmp/spy.out || bad "other jobs' directories"; ok "other jobs' directories stay hidden"
kill -0 "$victim" || bad "a job can end another"; ok "a job cannot signal another"

# Only the job that takes too much memory ends.
set +e; start --memory-mib 128 --user runner -- python3 -c 'x = bytearray(512 << 20); print(len(x))' > /tmp/oom.out 2>&1; code=$?; set -e
[ $code != 0 ] && ! grep -q 536870912 /tmp/oom.out || bad "memory limit" "exit $code $(cat /tmp/oom.out)"; ok "the memory limit ends a job (exit $code)"
kill -0 "$victim" || bad "the memory limit ended another job"; ok "the memory limit spares the other job"
set +e; start --pids 32 --user runner -- bash -c 'for i in $(seq 100); do sleep 5 & done 2>&1; wait' > /tmp/pids.out 2>&1; set -e
grep -q 'Resource temporarily unavailable' /tmp/pids.out || bad "process limit" "$(tail -2 /tmp/pids.out)"; ok "the process limit holds"
echo go >&5; wait "$victim"; same "the first job finishes" "$(cat /tmp/victim.out)" file-canary-7f3

# The whole image is the job's to change, caches included, and the guest's own copy stays as it was.
cache=$(ls -d /opt/fabric-ci/downloads/npm)
same "cache writes stay private" "$(start --user runner -- sh -c "echo mine > $cache/proof; cat $cache/proof")$(ls "$cache/proof" 2>/dev/null)" mine
mkdir -p /data/in /data/out; echo given > /data/in/file; chmod 777 /data/out
same binds "$(start --user runner --bind /data/in:/in:ro --bind /data/out:/deep/out -- sh -c 'cat /in/file; echo x 2>/dev/null > /in/file || echo refused; echo made > /deep/out/file; ls /data 2>/dev/null' | tr '\n' ' ')$(cat /data/out/file)" 'given refused made'
# Nothing outlives a job, not its daemons and not its files.
start --user runner -- sh -c 'setsid sleep 987 > /dev/null 2>&1 & dd if=/dev/zero of=/tmp/big bs=1M count=64 2> /dev/null' > /dev/null
! pgrep -f 'sleep 987' > /dev/null || bad "a daemon outlived its job"; ok "a job's daemons end with it"
mkdir -p /disk; for s in /sys/block/vd*/serial; do [ "$(cat "$s")" != fabric-work ] || mount -t ext4 "/dev/$(basename "$(dirname "$s")")" /disk; done
same "job files are removed" "$(ls /disk/fabric-jobs | wc -l)" 0
# A killed launcher's files go when the next job starts.
start --user runner -- sleep 300 & sleep 1; echo 1 > "$(cat /tmp/last-cgroup)/cgroup.kill"; wait || true
same "a killed job leaves its files" "$(ls /disk/fabric-jobs | wc -l)" 1
start --user runner -- true; same "the next job removes them" "$(ls /disk/fabric-jobs | wc -l)" 0
begin=$(date +%s%N); start --user runner -- true; echo "ok started and ended a job in $((($(date +%s%N) - begin) / 1000000)) ms"
echo proven
