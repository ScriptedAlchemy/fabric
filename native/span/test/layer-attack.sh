#!/bin/bash
# Runs in a native guest as root, like layer-proof.sh. Setups that break things or run out of room must not reach the
# guest, hold up a job or be repeated for every job that waited. Prints "ok NAME" or "not ok NAME" for each check.
set -uo pipefail
install -m 755 "${1:?path of the launcher}" /usr/local/bin/fabric-job; failures=0
same() { if [ "$2" = "$3" ]; then echo "ok $1"; else echo "not ok $1: got '$2', want '$3'"; failures=$((failures + 1)); fi; }
grep -qw memory /sys/fs/cgroup/cgroup.subtree_control || echo +memory > /sys/fs/cgroup/cgroup.subtree_control
grep -qw pids /sys/fs/cgroup/cgroup.subtree_control || echo +pids > /sys/fs/cgroup/cgroup.subtree_control
mkdir -p /span-local /project /store /small /mnt/other /given; mount -t tmpfs -o size=2m none /small; echo given > /given/file; chmod 777 /mnt/other
store=/store
layered() { (c=$(mktemp -d /sys/fs/cgroup/attack-XXXXXX); echo "$BASHPID" > "$c/cgroup.procs"; exec timeout 60 fabric-job --memory-mib 256 --layers $store --base attack --project /project --setup setup --user 0:0 "$@"); }
setup() { { echo '#!/bin/bash'; cat; } > /project/setup; chmod 755 /project/setup; }
three() { for i in 1 2 3; do (layered -- true > /dev/null 2> /tmp/three$i; echo $? > /tmp/status$i) & done; wait; }
runs() { cat /tmp/three[123] | grep -c 'running setup'; }

setup <<'S'
rm -rf /etc /opt; mkdir -p /mnt/other; ln -s /mnt/other /etc; ln -s /mnt/other /opt
S
layered --bind /given:/opt/bound --bind /given/file:/etc/one -- true > /tmp/links 2>&1; status=$?
same "links in a layer lead nowhere outside the job" "$(ls -A /mnt/other | tr '\n' ' ')" ""
same "and the job still starts" "$status $(grep -v 'layer' /tmp/links)" "0 "
setup <<'S'
rm -rf /etc; ln -s /mnt/missing /etc; rm -rf /opt; ln -s /mnt/other /opt
S
layered --bind /given:/opt/bound -- true > /tmp/links 2>&1; status=$?
same "a link to nothing refuses the job and touches nothing" "$status $(ls -A /mnt/other /mnt/missing 2> /dev/null | grep -v ^/mnt | tr -d '\n')" "125 "

setup <<'S'
rm -f /etc/environment /etc/hosts /etc/machine-id; mkfifo /etc/environment /etc/hosts /etc/machine-id
S
same "a FIFO in place of a file does not hold a job up" "$(layered -- sh -c 'cat /etc/hosts > /dev/null; echo started' 2> /dev/null)" started

setup <<'S'
printf 'HOME=/elsewhere\nMINE=setup\nNEW=setup\nPATH=/opt/tool:/usr/bin:/bin\n' > /etc/environment
S
same "a setup's variables do not replace the caller's" "$(MINE=caller layered -- sh -c 'echo $HOME $MINE $NEW $PATH' 2> /dev/null)" "/root caller setup /opt/tool:/usr/bin:/bin"
same "a job cannot read where its layer is kept" "$(layered -- sh -c 'tr "\0" "\n" < /proc/1/cmdline' 2> /dev/null | grep -c -e /store -e fabric-layers)" 0

setup <<'S'
sleep 5; bash -c 'x=$(head -c 400000000 /dev/zero | tr "\0" x)'; echo went on
S
three
same "a setup without enough memory runs once for three jobs" "$(cat /tmp/status[123] | tr '\n' ' ')$(runs)" "125 125 125 1"
same "and each is told why" "$(cat /tmp/three[123] | grep -c 'ran out of its 256 MiB')" 3

store=/small
setup <<'S'
sleep 5; for i in $(seq 200); do head -c 65536 /dev/zero | tr '\0' x; done; echo; touch /finished; head -c 4000000 /dev/urandom > /big
S
begin=$SECONDS; three
same "a full store ends a setup once for three jobs" "$(cat /tmp/status[123] | tr '\n' ' ')$(runs)" "125 125 125 1"
[ $((SECONDS - begin)) -lt 50 ]; same "and never holds it up" $? 0
[ $failures = 0 ] && echo proven; exit $failures
