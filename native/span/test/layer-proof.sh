#!/bin/bash
# Runs in a native guest as root, on any glibc image with bash, with the span agent as the first argument. The second
# argument is a directory for the store, by default one on the guest's own disk. Prints "ok NAME" for each check.
set -euo pipefail
job=${1:?path of the launcher}; store=${2:-/store}
install -m 755 "$job" /usr/local/bin/fabric-job; job=/usr/local/bin/fabric-job
ok() { echo "ok $1"; }
bad() { echo "not ok $1: ${2-}"; exit 1; }
same() { [ "$2" = "$3" ] || bad "$1" "got '$2', want '$3'"; ok "$1"; }
grep -qw memory /sys/fs/cgroup/cgroup.subtree_control || echo +memory > /sys/fs/cgroup/cgroup.subtree_control
grep -qw pids /sys/fs/cgroup/cgroup.subtree_control || echo +pids > /sys/fs/cgroup/cgroup.subtree_control
mkdir -p /span-local "$store" /project/ci /out; chmod 777 /out
enter() { local c; c=$(mktemp -d /sys/fs/cgroup/proof-XXXXXX); echo "$c" > /tmp/last-cgroup; echo "$BASHPID" > "$c/cgroup.procs"; }
layered() { (enter; exec "$job" --memory-mib 512 --layers "$store" --base proof-image --project /project --setup ci/setup.sh --setup-file lock "$@"); }
count() { grep -c 'running ci/setup.sh' "$1" || true; }
keys() { find "$store/keys" -type f | wc -l; }
disk() { mkdir -p /disk; mountpoint -q /disk || for s in /sys/block/vd*/serial; do [ "$(cat "$s")" != fabric-work ] || mount -t ext4 "/dev/$(basename "$(dirname "$s")")" /disk; done; }

mkdir -p /usr/share/proof/old; echo old > /usr/share/proof/old/file; echo base > /project/lock; echo undeclared > /project/secret
cat > /project/ci/setup.sh <<'S'
#!/bin/bash
set -eu
echo "setup sees: $(ls -A /fabric/setup | tr '\n' ' ')env=${SECRET-none} fds=$(ls /proc/self/fd | tr '\n' ' ')store=$(ls -d "$(cat store-path 2>/dev/null || echo /store)"/keys 2>/dev/null || echo hidden)"
useradd --create-home builder
printf '#!/bin/sh\necho tool %s\n' "$(cat lock)" > /usr/local/bin/tool; chmod 4755 /usr/local/bin/tool; ln /usr/local/bin/tool /usr/local/bin/tool-link
ln -s tool /usr/local/bin/tool-symlink
echo mine > /home/builder/cache; chown builder:builder /home/builder/cache
rm /etc/debian_version; rm -rf /usr/share/base-files; mkdir /usr/share/base-files; echo new > /usr/share/base-files/new
mkdir -p /opt/many; for i in $(seq 2000); do echo "$i" > /opt/many/$i; done
printf 'PATH=/opt/tools:/usr/local/bin:/usr/bin:/bin\nCACHE="/opt/many"\n' > /etc/environment
S
chmod 755 /project/ci/setup.sh
inspect='tool; tool-symlink; id -un; stat -c "%U %a %h" /home/builder/cache /usr/local/bin/tool; [ /usr/local/bin/tool -ef /usr/local/bin/tool-link ] && echo linked; ls /etc/debian_version 2>/dev/null || echo deleted; ls -A /usr/share/base-files; ls /opt/many | wc -l; echo $PATH $CACHE; ls -A /fabric 2>/dev/null || echo clean; echo x > /opt/many/1 2>/dev/null || echo refused'
want='tool base|tool base|builder|builder 644 1|root 4755 2|linked|deleted|new|2000|/opt/tools:'"$PATH"' /opt/many|clean|refused|'

echo 'PATH=/usr/local/bin:/usr/bin:/bin' > /etc/environment
exec 7< /project/secret
SECRET=canary layered --user builder -- bash -c "$inspect" > /tmp/first 2> /tmp/first.log || bad "the first job" "$(cat /tmp/first.log)"
exec 7<&-
same "a job starts on the setup's changes" "$(tr '\n' '|' < /tmp/first)" "$want"
same "the setup ran once" "$(count /tmp/first.log)" 1
grep -q 'setup sees: ci lock env=none fds=0 1 2 3 store=hidden' /tmp/first.log || bad "what a setup sees" "$(grep 'setup sees' /tmp/first.log)"
ok "a setup sees its declared files and no secret, open file or store"
grep -q 'setup sees' "$store"/logs/* || bad "the setup's log"; ok "the setup's log is kept"
begin=$(date +%s%N); layered --user builder -- bash -c "$inspect" > /tmp/second 2> /tmp/second.log; took=$((($(date +%s%N) - begin) / 1000000))
same "the second job is the same" "$(tr '\n' '|' < /tmp/second)" "$want"
same "the second job runs no setup" "$(count /tmp/second.log)" 0; echo "ok a warm job took $took ms"

layered --user 0:0 -- bash -c 'echo poison > /usr/local/bin/tool; rm -rf /opt/many; echo poison > /etc/environment; cat /usr/local/bin/tool' > /tmp/poison 2>/dev/null
same "a job's root can change its own copy" "$(cat /tmp/poison)" poison
same "and no other job's" "$(layered --user builder -- bash -c "$inspect" 2>/dev/null | tr '\n' '|')" "$want"

echo changed > /project/lock
same "a changed file makes a new layer" "$(layered --user builder -- tool 2> /tmp/changed.log) $(count /tmp/changed.log) $(keys)" "tool changed 1 2"
echo base > /project/lock
same "the old layer is still there" "$(layered --user builder -- tool 2> /tmp/old.log) $(count /tmp/old.log)" "tool base 0"

echo crowd > /project/lock
for i in 1 2 3 4; do layered --user builder -- tool > /tmp/crowd$i 2> /tmp/crowd$i.log & done; wait
same "four jobs at once run one setup" "$(cat /tmp/crowd[1-4] | sort | uniq -c | xargs) $(cat /tmp/crowd?.log | grep -c 'running ci/setup.sh')" "4 tool crowd 1"

# Another guest has no copy of its own yet.
disk; rm -rf /disk/fabric-layers
same "a new guest unpacks the stored layer" "$(layered --user builder -- bash -c "$inspect" 2> /tmp/unpack.log | tr '\n' '|')$(count /tmp/unpack.log)" "${want//tool base/tool crowd}0"
sed -n 's/^fabric-job: /ok /p' /tmp/unpack.log
rm -rf /disk/fabric-layers; for blob in "$store"/blobs/*; do printf x | dd of="$blob" bs=1 seek=5000 conv=notrunc status=none; done
same "a damaged layer is made again" "$(layered --user builder -- tool 2> /tmp/damaged.log) $(count /tmp/damaged.log)" "tool crowd 1"

cp /project/ci/setup.sh /tmp/good; before=$(keys)
printf '#!/bin/bash\necho broken because of a typo; sleep 2; exit 3\n' > /project/ci/setup.sh
for i in 1 2 3; do (set +e; layered -- true > /dev/null 2> /tmp/fail$i.log; echo $? > /tmp/fail$i) & done; wait
same "a failed setup fails the jobs that waited" "$(cat /tmp/fail[1-3] | xargs) $(cat /tmp/fail?.log | grep -c 'running ci/setup.sh') $(cat /tmp/fail?.log | grep -c 'because of a typo')" "125 125 125 1 3"
same "and keeps nothing" "$(keys)" "$before"
layered -- true 2> /tmp/again.log && bad "a failed setup"; same "and the next job tries again" "$(count /tmp/again.log)" 1

printf '#!/bin/bash\ntouch /half; sleep 30\n' > /project/ci/setup.sh
layered -- true 2> /tmp/cancel.log & waiting=$!; sleep 1; kill -TERM "$(pgrep -of 'fabric-job __keep')"; code=0; wait $waiting || code=$?
same "a cancelled setup keeps nothing" "$code $(keys)" "125 $before"
layered -- true 2> /tmp/kill.log & sleep 1; echo 1 > "$(cat /tmp/last-cgroup)/cgroup.kill"; wait || true
same "nor does a killed one" "$(keys)" "$before"
printf '#!/bin/bash\ntouch /half; sleep 30\n' > /project/ci/setup.sh
layered -- true 2> /tmp/lead.log & sleep 1; (layered -- ls /half > /tmp/next 2> /tmp/next.log) & next=$!; sleep 1
kill -TERM "$(pgrep -of 'fabric-job __keep')"; sleep 1
grep -q 'running ci/setup.sh' /tmp/next.log || bad "a waiting job takes over" "$(cat /tmp/next.log)"; ok "a waiting job takes over from a cancelled one"
kill -TERM "$(pgrep -of 'fabric-job __keep')" || true; wait
rm /project/lock; ln -s /etc/shadow /project/lock
layered -- true 2> /tmp/link.log && bad "a setup file that is a link"; grep -q 'not a regular file' /tmp/link.log || bad "a setup file that is a link" "$(cat /tmp/link.log)"; ok "a setup file cannot be a link"
same "every job's files are removed" "$(ls /disk/fabric-jobs | grep -c ^job- || true)" 0
du -sh "$store" | sed 's/^/ok store /'
echo proven
