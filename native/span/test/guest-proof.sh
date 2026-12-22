#!/bin/sh
# Runs inside a guest: proves fabric-span on one kernel through hub-local.
#   sh guest-proof.sh SPAN PROOF DIR [SPAWN_CALLER [EXEC_CALLER]]
# SPAN is the fabric-span binary, PROOF the same agent built with its test-only roles hub-local, wait-status and
# spawn-loop, DIR an empty writable directory, and SPAWN_CALLER and EXEC_CALLER the optional
# static builds of spawn-caller.c and exec-caller.c. LOOPS sets the busy loop of each fan-out process.
# Prints "ok NAME ..." or "not ok NAME ..." per case and "proof failures=N" last.
# Commands meant to run on the other member are named by path: BusyBox ash runs some applets,
# such as sleep and cat, inside the shell without an exec when they are named bare.
SPAN=$1
PROOF=$2
DIR=$3
CALLER=$4
EXEC=$5
LOOPS=${LOOPS:-200000}
failures=0
cd "$DIR" || exit 2

pass() { echo "ok $*"; }
fail() { echo "not ok $*"; failures=$((failures + 1)); }

# hub NAME [hub-local flags] -- COMMAND...: run hub-local on members of SPAN, keeping its output, stderr and status.
hub() {
  name=$1
  shift
  "$PROOF" hub-local --agent "$SPAN" "$@" < /dev/null > "$name.out" 2> "$name.err"
  echo $? > "$name.rc"
}

# tally NAME MEMBER FIELD: one number from a member's accounting line.
tally() {
  grep "^fabric-span: member=$2 " "$1.err" | tr ' ' '\n' | sed -n "s/^$3=//p"
}

# expect NAME CONDITION DETAIL
expect() {
  if eval "$2"; then pass "$1 $3"; else fail "$1 $3"; cat "$1.err" | sed 's/^/# /'; fi
}

# Fan-out: 40 busy processes, each writing a file, on one member and then on two.
cat > work.sh <<'WORK'
i=0
while [ $i -lt $LOOPS ]; do i=$((i + 1)); done
printf 'item %s\n' "$1" | sha256sum > "$OUT/$1"
WORK
# Declare heavy workers from the first exec so the split uses job shares, independent of the guest's sampled load.
# Only workers can spawn remotely here. The drained and burst cases below exercise measured placement.
fanout='n=1; while [ $n -le 40 ]; do FABRIC_SPAN_COST=cpu:1m /bin/sh "$DIR/work.sh" $n & n=$((n + 1)); done; wait; exit 7'
mkdir -p one two
OUT=$DIR/one DIR=$DIR LOOPS=$LOOPS hub fanout-one --members 1 -- /bin/sh -c "$fanout"
OUT=$DIR/two DIR=$DIR LOOPS=$LOOPS hub fanout-two --cpus 2,3 -- /bin/sh -c "$fanout"
(cd one && sha256sum $(seq 1 40)) > one.sums 2>/dev/null
(cd two && sha256sum $(seq 1 40)) > two.sums 2>/dev/null
remote=$(tally fanout-two b spawned)
expect fanout-one '[ "$(cat fanout-one.rc)" = 7 ] && [ "$(wc -l < one.sums)" = 40 ]' "status=$(cat fanout-one.rc) files=$(wc -l < one.sums)"
expect fanout-two '[ "$(cat fanout-two.rc)" = 7 ] && cmp -s one.sums two.sums && [ "${remote:-0}" -gt 0 ] && [ "$remote" -lt 40 ]' \
  "status=$(cat fanout-two.rc) digests-match=$(cmp -s one.sums two.sums && echo yes || echo no) member-a=$((40 - ${remote:-0})) member-b=${remote:-0} files=$(wc -l < two.sums)"

# Drained stdin: make gives every parallel job but one a stdin pipe whose writer it has closed. Each worker here
# reads such a pipe to end of file before it execs, and is then placed by load as if its stdin were /dev/null.
drained='FABRIC_SPAN=remote /bin/true; for n in $(seq 1 40); do true | FABRIC_SPAN_COST=cpu:2s /bin/sh -c "cat > /dev/null; exec /bin/sh $DIR/work.sh $n" & done; wait'
mkdir -p drained
OUT=$DIR/drained DIR=$DIR LOOPS=$LOOPS hub drained-stdin --cpus 2,3 -- /bin/sh -c "$drained"
(cd drained && sha256sum $(seq 1 40)) > drained.sums 2>/dev/null
remote=$(tally drained-stdin b spawned)
remote=$((${remote:-0} - 1))
expect drained-stdin '[ "$(cat drained-stdin.rc)" = 0 ] && cmp -s one.sums drained.sums && [ "${remote:-0}" -gt 0 ]' \
  "status=$(cat drained-stdin.rc) digests-match=$(cmp -s one.sums drained.sums && echo yes || echo no) member-b=${remote:-0}"

# Burst: 80 jobs started at once by a shell loop, each hashing its own stream through a pipeline, as the span bench
# does. On 5+5 vCPUs the jobs use both members, and the stages of a job stay on the member that runs the job. The stages
# are named by path because ash runs bare head and sha256sum in a forked shell without an exec.
cat > burst.sh <<'BURST'
FABRIC_SPAN=remote /bin/true
i=1
while [ $i -le 80 ]; do
  FABRIC_SPAN_COST=cpu:2s /bin/sh -ec '{ echo "$1"; /bin/head -c 33554432 /dev/zero; } | /bin/sha256sum > "$OUT/$1"' job $i &
  i=$((i + 1))
done
wait
BURST
mkdir -p burst-one burst-two
OUT=$DIR/burst-one hub burst-one --members 1 -- /bin/sh "$DIR/burst.sh"
OUT=$DIR/burst-two hub burst-two --cpus 5,5 -- /bin/sh "$DIR/burst.sh"
(cd burst-one && sha256sum $(seq 1 80)) > burst-one.sums 2>/dev/null
(cd burst-two && sha256sum $(seq 1 80)) > burst-two.sums 2>/dev/null
remote=$(tally burst-two b spawned)
remote=$((${remote:-0} - 1))
# A stage stays local for either its output pipe or its live input pipe.
stages=$(grep '^fabric-span: member=a ' burst-two.err | tr ', ' '\n\n' |
  awk -F: '$1 == "pipeline" || $1 == "stdin-local" { n += $2 } END { print n+0 }')
expect burst '[ "$(wc -l < burst-two.sums)" = 80 ] && cmp -s burst-one.sums burst-two.sums && [ "$remote" -gt 0 ] && [ "$remote" -lt 80 ] && [ "${stages:-0}" = $((2 * (80 - remote))) ]' \
  "digests-match=$(cmp -s burst-one.sums burst-two.sums && echo yes || echo no) member-a=$((80 - ${remote:-0})) member-b=${remote:-0} stages-kept=${stages:-0}"

hub exit-status -- /bin/sh -c 'FABRIC_SPAN=remote /bin/sh -c "exit 42"; echo "rc=$?"'
expect exit-status '[ "$(cat exit-status.out)" = rc=42 ] && [ "$(tally exit-status b spawned)" = 1 ]' "$(cat exit-status.out)"

hub signal -- /bin/sh -c "FABRIC_SPAN=local $PROOF wait-status FABRIC_SPAN=remote -- /bin/sh -c 'kill -TERM \$\$'"
expect signal '[ "$(cat signal.out)" = "signaled 15" ] && [ "$(tally signal b spawned)" = 1 ]' "$(cat signal.out)"

hub enoent -- /bin/sh -c "FABRIC_SPAN=local $PROOF wait-status FABRIC_SPAN=remote -- $DIR/missing"
expect enoent 'grep -q "^start-error 2 " enoent.out && [ "$(tally enoent b spawned)" = 0 ]' "$(cat enoent.out)"

# FABRIC_SPAN_TARGET names one member. The origin is idle here, so load alone keeps every exec on member a: a process on
# member b is the pin's doing. A name that is no member's, stdin that cannot be carried and a descriptor the member
# could not open each fail the exec with a line on stderr, and the command runs on neither member.
hub target -- /bin/sh -c 'FABRIC_SPAN_TARGET=b /bin/sh -c "exit 42" < /dev/null; echo "rc=$?"'
expect target '[ "$(cat target.out)" = rc=42 ] && [ "$(tally target b spawned)" = 1 ]' "$(cat target.out) member-b=$(tally target b spawned)"
hub target-origin -- /bin/sh -c 'FABRIC_SPAN=remote FABRIC_SPAN_TARGET=a /bin/sh -c "exit 43" < /dev/null; echo "rc=$?"'
expect target-origin '[ "$(cat target-origin.out)" = rc=43 ] && [ "$(tally target-origin b spawned)" = 0 ]' \
  "$(cat target-origin.out) member-b=$(tally target-origin b spawned)"
hub target-output -- /bin/sh -c "FABRIC_SPAN_TARGET=b /bin/cat $DIR/work.sh < /dev/null | /bin/sha256sum"
expect target-output '[ "$(cut -d" " -f1 target-output.out)" = "$(sha256sum < work.sh | cut -d" " -f1)" ] && [ "$(tally target-output b spawned)" = 1 ]' \
  "member-b=$(tally target-output b spawned)"
hub target-unknown -- /bin/sh -c "FABRIC_SPAN_TARGET=nobody /bin/touch $DIR/target-unknown.ran < /dev/null; echo \"rc=\$?\""
expect target-unknown '[ "$(cat target-unknown.out)" = rc=126 ] && [ ! -e target-unknown.ran ] && [ "$(tally target-unknown b spawned)" = 0 ] &&
  grep -q "^fabric-span: FABRIC_SPAN_TARGET=nobody: no span member has that name; the members are a, b$" target-unknown.err' \
  "$(cat target-unknown.out) $(grep FABRIC_SPAN_TARGET target-unknown.err)"
hub target-alone --members 1 -- /bin/sh -c "FABRIC_SPAN_TARGET=b /bin/touch $DIR/target-alone.ran < /dev/null; echo \"rc=\$?\""
expect target-alone '[ "$(cat target-alone.out)" = rc=126 ] && [ ! -e target-alone.ran ] &&
  grep -q "^fabric-span: FABRIC_SPAN_TARGET=b: no span member has that name; the members are a$" target-alone.err' \
  "$(cat target-alone.out) $(grep FABRIC_SPAN_TARGET target-alone.err)"
hub target-stdin -- /bin/sh -c "/bin/cat $DIR/work.sh | FABRIC_SPAN_TARGET=b /bin/touch $DIR/target-stdin.ran; echo \"rc=\$?\""
expect target-stdin '[ "$(cat target-stdin.out)" = rc=126 ] && [ ! -e target-stdin.ran ] && [ "$(tally target-stdin b spawned)" = 0 ] &&
  grep -q "^fabric-span: FABRIC_SPAN_TARGET=b: /bin/touch cannot run on that member: its stdin is neither /dev/null nor a pipe at end of file" target-stdin.err' \
  "$(cat target-stdin.out) $(grep FABRIC_SPAN_TARGET target-stdin.err)"
hub target-fd3 -- /bin/sh -c "exec 3> fd3.pinned; FABRIC_SPAN_TARGET=b /bin/touch $DIR/target-fd3.ran < /dev/null; echo \"rc=\$?\""
expect target-fd3 '[ "$(cat target-fd3.out)" = rc=126 ] && [ ! -e target-fd3.ran ] && [ "$(tally target-fd3 b spawned)" = 0 ] &&
  grep -q "^fabric-span: FABRIC_SPAN_TARGET=b: /bin/touch cannot run on that member: it inherits a descriptor above 2" target-fd3.err' \
  "$(cat target-fd3.out) $(grep FABRIC_SPAN_TARGET target-fd3.err)"
# BusyBox can run touch without exec. Use a distinct executable name so the shell must search PATH and issue execve.
printf '%s\n' '#!/bin/sh' 'exec /bin/touch "$1"' > span-mark
chmod +x span-mark
hub target-found -- /bin/sh -c "PATH=$DIR/absent:/nowhere:$DIR FABRIC_SPAN_TARGET=b span-mark $DIR/target-found.ran < /dev/null"
expect target-found '[ -e target-found.ran ] && [ "$(tally target-found b spawned)" = 1 ]' "member-b=$(tally target-found b spawned)"
hub target-path -- /bin/sh -c "PATH=$DIR/absent:/nowhere:$DIR FABRIC_SPAN_TARGET=nobody span-mark $DIR/target-path.ran < /dev/null; echo \"rc=\$?\""
expect target-path '[ ! -e target-path.ran ] && ! grep -qx rc=0 target-path.out && [ "$(grep -c "^fabric-span: FABRIC_SPAN_TARGET=nobody" target-path.err)" = 1 ]' \
  "$(cat target-path.out) refusals=$(grep -c '^fabric-span: FABRIC_SPAN_TARGET=nobody' target-path.err)"

head -c 8388608 /dev/urandom > in
local_sum=$(sha256sum < in | cut -d' ' -f1)
hub stdin -- /bin/sh -c "/bin/cat $DIR/in | FABRIC_SPAN=remote /bin/sha256sum"
expect stdin '[ "$(cut -d" " -f1 stdin.out)" = "$local_sum" ] && [ "$(tally stdin b spawned)" = 0 ]' "bytes=8388608 sha256=$(cut -d' ' -f1 stdin.out)"
hub stdin-ownership -- /bin/sh -c 'printf "1\n2\n3\nend\n" | { for i in 1 2 3; do read -r n || exit 2; FABRIC_SPAN=remote /bin/true; echo "$n"; done; read -r n && [ "$n" = end ]; }'
expect stdin-ownership '[ "$(tr "\n" " " < stdin-ownership.out)" = "1 2 3 " ] && [ "$(tally stdin-ownership b spawned)" = 0 ]' "$(tr '\n' ' ' < stdin-ownership.out)"
printf '1\n2\n3\n' > shared-offset
hub stdin-offset -- /bin/sh -c 'while read -r n; do FABRIC_SPAN=remote /bin/true; echo "$n"; done < shared-offset'
expect stdin-offset '[ "$(tr "\n" " " < stdin-offset.out)" = "1 2 3 " ] && [ "$(tally stdin-offset b spawned)" = 0 ]' "$(tr '\n' ' ' < stdin-offset.out)"
cat > fd-kind.sh <<'FD_KIND'
if [ -c /proc/self/fd/0 ]; then echo char; elif [ -p /proc/self/fd/0 ]; then echo pipe; else exit 2; fi
! read -r line
FD_KIND
hub stdin-kind -- /bin/sh -c "FABRIC_SPAN=remote /bin/sh $DIR/fd-kind.sh < /dev/null; true | { read -r line || FABRIC_SPAN=remote /bin/sh $DIR/fd-kind.sh; }"
expect stdin-kind '[ "$(cat stdin-kind.rc)" = 0 ] && [ "$(tr "\n" " " < stdin-kind.out)" = "char pipe " ] && [ "$(tally stdin-kind b spawned)" = 2 ]' "$(tr '\n' ' ' < stdin-kind.out)"
# A socket stdin carries input one way once its process is placed: a write to it fails and loses nothing.
hub stdin-socket-local -- "$PROOF" socket-stdin local
expect stdin-socket-local 'grep -q "^child wrote=[1-9].* read=8388608 end=<nil>" stdin-socket-local.out && [ "$(tally stdin-socket-local b spawned)" = 0 ] &&
  [ "$(sed -n "s/^child wrote=\([0-9]*\).*/\1/p" stdin-socket-local.out)" = "$(sed -n "s/.*received=\([0-9]*\).*/\1/p" stdin-socket-local.out)" ]' \
  "$(tr '\n' ' ' < stdin-socket-local.out)"
hub stdin-socket -- "$PROOF" socket-stdin remote
expect stdin-socket 'grep -q "^child wrote=0 error=broken pipe read=8388608 end=<nil>" stdin-socket.out &&
  grep -q "^parent sent=8388608 received=0 exit=<nil>" stdin-socket.out && [ "$(tally stdin-socket b spawned)" = 1 ]' \
  "$(tr '\n' ' ' < stdin-socket.out)"
hub pipeline -- /bin/sh -c "FABRIC_SPAN=remote /bin/cat $DIR/in | /bin/sha256sum"
expect pipeline '[ "$(cut -d" " -f1 pipeline.out)" = "$local_sum" ] && [ "$(tally pipeline b spawned)" = 1 ]' "remote-producer sha256=$(cut -d' ' -f1 pipeline.out)"

# SIGINT to the root command's process group while two remote sleeps run; each has its own null stdin.
count_sleeps() {
  n=0
  for f in /proc/[0-9]*/cmdline; do
    [ "$(tr '\0' ' ' < "$f" 2>/dev/null)" = "/bin/sleep 1000 " ] && n=$((n + 1))
  done
  echo $n
}
"$PROOF" hub-local --agent "$SPAN" -- /bin/sh -c "echo \$\$ > $DIR/root.pid; FABRIC_SPAN=remote /bin/sleep 1000 < /dev/null | FABRIC_SPAN=remote /bin/sleep 1000 < /dev/null; echo after" \
  < /dev/null > sigint.out 2> sigint.err &
hub_pid=$!
while [ "$(count_sleeps)" -lt 4 ]; do sleep 0.05; done
names=""
for exe in /proc/[0-9]*/exe; do
  [ "$(readlink "$exe" 2>/dev/null)" = /.s ] || continue
  task=${exe%/exe}
  while [ "$(cat "$task/comm" 2>/dev/null)" = .s ]; do sleep 0.05; done
  names="$names $(cat "$task/comm" 2>/dev/null):$(tr '\0' ' ' < "$task/cmdline" 2>/dev/null | sed 's/ $//')"
done
kill -INT -"$(cat root.pid)"
wait $hub_pid
echo $? > sigint.rc
expect ps '[ "$names" = " sleep:/bin/sleep 1000 sleep:/bin/sleep 1000" ]' "stubs=[$names ]"
expect sigint '[ "$(count_sleeps)" = 0 ] && [ "$(cat sigint.rc)" = 130 ] && ! grep -q after sigint.out && [ "$(tally sigint b spawned)" = 2 ]' \
  "status=$(cat sigint.rc) sleeps-left=$(count_sleeps)"

# Aborting a command ends everything it started on both members: a process that left its session holding the root's
# stdout here, one that left its session holding a placed process's stdout on the other member, and a placed pipeline.
count_aborted() {
  n=0
  for f in /proc/[0-9]*/cmdline; do
    case "$(tr '\0' ' ' < "$f" 2>/dev/null)" in "/bin/sleep 1001 "|"/bin/sleep 1002 "|"/bin/sleep 1003 ") n=$((n + 1)) ;; esac
  done
  echo $n
}
"$PROOF" hub-local --agent "$SPAN" -- /bin/sh -c "
FABRIC_SPAN=local setsid /bin/sh -c 'exec /bin/sleep 1001' &
FABRIC_SPAN=remote /bin/sh -c 'setsid /bin/sh -c \"exec /bin/sleep 1002\" & wait' &
FABRIC_SPAN=remote /bin/sh -c '/bin/cat /dev/zero | /bin/sleep 1003' &
wait" < /dev/null > abort.out 2> abort.err &
hub_pid=$!
while [ "$(count_aborted)" -lt 3 ]; do sleep 0.05; done
kill -USR1 $hub_pid
wait $hub_pid
echo $? > abort.rc
expect abort '[ "$(cat abort.rc)" = 137 ] && [ "$(count_aborted)" = 0 ] && [ "$(tally abort b spawned)" = 2 ]' \
  "status=$(cat abort.rc) left=$(count_aborted)"

# Flood: a remote process whose output is not read holds about one credit window (1 MiB), not an unbounded queue.
rss() { grep VmRSS "/proc/$1/status" 2>/dev/null | tr -s ' ' | cut -d' ' -f2; }
memberpid() { grep -l "member.--name.$1" /proc/[0-9]*/cmdline 2>/dev/null | head -1 | cut -d/ -f3; }
flood() {
  "$PROOF" hub-local --agent "$SPAN" -- /bin/sh -c "$2" < /dev/null > "$1.out" 2> "$1.err" &
  h=$!
  sleep 3
  peak=0
  for p in $(memberpid a) $(memberpid b) $(for e in /proc/[0-9]*/exe; do [ "$(readlink "$e" 2>/dev/null)" = /.s ] && { e=${e%/exe}; echo "${e#/proc/}"; }; done); do
    r=$(rss "$p")
    [ "${r:-0}" -gt "$peak" ] && peak=$r
  done
  wait $h
  expect "$1" '[ "$peak" -gt 0 ] && [ "$peak" -lt 49152 ]' "largest-rss=${peak}kB after 3s"
}
flood flood-stdout 'FABRIC_SPAN=remote /bin/cat /dev/zero | /bin/sleep 5'

# A remote producer whose reader goes away: one that ignores SIGPIPE sees EPIPE, one that does not dies by it.
hub epipe-ignored -- /bin/sh -c 'FABRIC_SPAN=remote /bin/sh -c "trap \"\" PIPE; n=0; while echo y; do n=\$((n + 1)); [ \$n -ge 200000 ] && exit 9; done; echo producer-saw-epipe >&2" | /bin/head -n1 > /dev/null'
expect epipe-ignored 'grep -q producer-saw-epipe epipe-ignored.err && [ "$(tally epipe-ignored b spawned)" = 1 ]' "$(grep -c producer-saw-epipe epipe-ignored.err) rc=$(cat epipe-ignored.rc)"
hub epipe-default -- /bin/sh -c 'set -o pipefail; FABRIC_SPAN=remote /bin/sh -c "while echo y; do :; done" | /bin/head -n1 > /dev/null; echo rc=$?'
expect epipe-default '[ "$(cat epipe-default.out)" = rc=141 ] && [ "$(tally epipe-default b spawned)" = 1 ]' "$(cat epipe-default.out)"

# Hold the pipe reader until stderr has reached its file. A clean remote exit must
# still deliver the complete stdout stream before the origin reaps the stub.
hub split-output -- /bin/sh -ec '
  FABRIC_SPAN=remote /bin/sh -ec "/bin/head -c 524288 /dev/zero; echo ready >&2" 2> split-output.marker |
    { while ! grep -qx ready split-output.marker; do sleep .05; done; wc -c; }
'
expect split-output '[ "$(cat split-output.rc)" = 0 ] && [ "$(cat split-output.out)" = 524288 ] && [ "$(tally split-output b spawned)" = 1 ]' \
  "bytes=$(cat split-output.out) remote=$(tally split-output b spawned)"

hub spawn-loop -- /bin/sh -c "FABRIC_SPAN=local $PROOF spawn-loop 1000 /bin/true"
expect spawn-loop '[ "$(cat spawn-loop.out)" = "spawn-loop ok 1000" ] && [ "$(tally spawn-loop b spawned)" = 1000 ]' \
  "$(cat spawn-loop.out) remote=$(tally spawn-loop b spawned)"

if [ -n "$CALLER" ]; then
  for mode in posix clone literal; do
    hub "caller-$mode" -- /bin/sh -c "FABRIC_SPAN=local $CALLER 1000 /bin/true $mode"
    expect "caller-$mode" '[ "$(cat caller-$mode.rc)" = 0 ] && [ "$(tally caller-$mode b spawned)" = 1000 ]' \
      "$(cat caller-$mode.out) remote=$(tally caller-$mode b spawned)"
  done
fi

# A program that cannot run anywhere, because another process has it open for writing, ends with status 126.
# The wait stays here: the case before leaves a load that could place it on b, where only the program may count.
cp /bin/busybox tb.bin
hub etxtbsy -- /bin/sh -c "(exec 4>> $DIR/tb.bin; /bin/sleep 5) & FABRIC_SPAN=local /bin/sleep 1; FABRIC_SPAN=remote $DIR/tb.bin true; echo rc=\$?; kill \$! 2> /dev/null"
expect etxtbsy 'grep -qx rc=126 etxtbsy.out && [ "$(tally etxtbsy b spawned)" = 1 ]' "$(tr '\n' ' ' < etxtbsy.out)"

# A member stops when its hub goes, and ends a descendant in its own session that holds the root's output.
stophang_root=00112233-4455-6677-8899-aabbccddeeff
( printf '%s\n' '{"t":"capacity","remote":0,"running":0,"routed":0,"members":[]}'
  printf '{"t":"spawn","id":"%s","path":"/bin/sh","argv":["sh","-c","setsid /bin/sleep 30 & echo started > stophang.ready"],"env":[],"cwd":"","stdin":"null-device","supervise":true}\n' "$stophang_root"
  /bin/sleep 2 ) | "$SPAN" member --name a > stophang.out 2> stophang.err
sleep30() { for f in /proc/[0-9]*/cmdline; do [ "$(tr '\0' ' ' < "$f" 2>/dev/null)" = "/bin/sleep 30 " ] && { f=${f%/cmdline}; echo "${f#/proc/}"; }; done; }
left=$(sleep30 | wc -l)
kill $(sleep30) 2> /dev/null
expect stophang '[ "$left" = 0 ] && [ -s stophang.ready ] && grep -Fq "\"t\":\"exit\",\"id\":\"$stophang_root\"" stophang.out' "descendant-alive-at-member-exit=$left"

# A script run by a relative path sees that path as $0 on the other member too.
printf '#!/bin/sh\necho "0=$0 args=$*"\n' > s.sh
chmod +x s.sh
hub script -- /bin/sh -c 'FABRIC_SPAN=remote ./s.sh a "b c"'
expect script '[ "$(cat script.out)" = "0=./s.sh args=a b c" ] && [ "$(tally script b spawned)" = 1 ]' "$(cat script.out)"

# A span started inside a span runs its commands here and leaves the outer one placing processes.
hub nested -- /bin/sh -c "FABRIC_SPAN=local $PROOF hub-local --agent $SPAN --members 1 -- /bin/echo inner-ran 2> /dev/null; FABRIC_SPAN=remote /bin/echo outer-next; [ -e /.s ] && echo stub-present"
expect nested '[ "$(tr "\n" " " < nested.out)" = "inner-ran outer-next stub-present " ] && [ "$(tally nested b spawned)" = 1 ]' "$(tr '\n' ' ' < nested.out)"

# A caller in a namespace of its own runs here: another member has neither its mounts nor its PIDs, and a stub in another
# network namespace could not reach the supervisor. Each case ends with an exec outside the namespace, which still moves.
if command -v unshare > /dev/null; then
  outside='FABRIC_SPAN=remote /bin/true'
  hub netns -- /bin/sh -c "FABRIC_SPAN=local unshare -n /bin/sh -c 'FABRIC_SPAN=remote /bin/echo in-netns; echo rc=\$?'; $outside"
  expect netns '[ "$(tr "\n" " " < netns.out)" = "in-netns rc=0 " ] && [ "$(tally netns b spawned)" = 1 ]' "$(tr '\n' ' ' < netns.out)"

  # The shape of a sandboxed test runner: private binds, then an exec of the test in fresh mount and PID namespaces.
  mkdir -p mountns/private mountns/shared
  echo private > mountns/private/mark
  echo shared > mountns/shared/mark
  cat > sandbox.sh <<'SANDBOX'
mount --bind "$1/private" "$1/shared" || exit 3
FABRIC_SPAN=remote /bin/cat "$1/shared/mark"
FABRIC_SPAN=remote /bin/sh -c 'echo "$1" > "$0"' "$1/shared/written" inside
SANDBOX
  hub mountns -- /bin/sh -c "FABRIC_SPAN=local unshare -m /bin/sh $DIR/sandbox.sh $DIR/mountns; $outside"
  expect mountns '[ "$(cat mountns.out)" = private ] && [ -e mountns/private/written ] && [ ! -e mountns/shared/written ] && [ "$(tally mountns b spawned)" = 1 ]' \
    "read=$(cat mountns.out) escaped-write=$([ -e mountns/shared/written ] && echo yes || echo no) member-b=$(tally mountns b spawned)"
  hub target-mountns -- /bin/sh -c "unshare -m /bin/sh -c 'FABRIC_SPAN_TARGET=b /bin/touch $DIR/target-mountns.ran < /dev/null; echo rc=\$?'"
  expect target-mountns '[ "$(cat target-mountns.out)" = rc=126 ] && [ ! -e target-mountns.ran ] && [ "$(tally target-mountns b spawned)" = 0 ] &&
    grep -q "^fabric-span: FABRIC_SPAN_TARGET=b: /bin/touch cannot run on that member: its caller is in a Linux namespace" target-mountns.err' \
    "$(cat target-mountns.out) $(grep FABRIC_SPAN_TARGET target-mountns.err)"

  # With a fork the shell is PID 1 of the namespace. Without one the caller keeps its own PID namespace, and only the
  # first child it forks, here the innermost shell, is PID 1.
  printf '%s\n' "FABRIC_SPAN=remote /bin/sh -c 'echo \$\$'; :" > pidns.sh
  hub pidns -- /bin/sh -c "FABRIC_SPAN=local unshare -p -f /bin/sh $DIR/pidns.sh; $outside"
  expect pidns '[ "$(cat pidns.out)" = 2 ] && [ "$(tally pidns b spawned)" = 1 ]' "pid=$(cat pidns.out) member-b=$(tally pidns b spawned)"
  printf '%s\n' "FABRIC_SPAN=remote exec /bin/sh -c 'FABRIC_SPAN=local /bin/sh -c \"echo \\\$\\\$\"; :'" > pidns-children.sh
  hub pidns-children -- /bin/sh -c "FABRIC_SPAN=local unshare -p /bin/sh $DIR/pidns-children.sh; $outside"
  expect pidns-children '[ "$(cat pidns-children.out)" = 1 ] && [ "$(tally pidns-children b spawned)" = 1 ]' \
    "child-pid=$(cat pidns-children.out) member-b=$(tally pidns-children b spawned)"
fi

# A descriptor above 2 the caller passes on keeps the exec here, where the descriptor is.
hub fd3 -- /bin/sh -c 'exec 3> fd3.file; FABRIC_SPAN=remote /bin/sh -c "echo to-fd3 >&3"; echo rc=$?; exec 3>&-; echo "file=[$(cat fd3.file)]"'
expect fd3 'grep -qx rc=0 fd3.out && grep -qx "file=\[to-fd3\]" fd3.out' "$(tr '\n' ' ' < fd3.out)"

if [ -n "$EXEC" ]; then
  # A remote process starts with its caller's uid, gid, groups, umask and limits.
  creds=$(mktemp -d /tmp/creds.XXXXXX)
  chmod 1777 "$creds"
  show='echo uid=$(id -u) gid=$(id -g) groups=$(id -G) umask=$(umask) nofile=$(ulimit -n); : > "$0"; stat -c "file=%a:%u:%g" "$0"'
  M=local "$EXEC" asuser /bin/sh -c "$show" "$creds/local" > creds-local.out 2>&1
  hub creds --cpus 5,1 -- /bin/sh -c "$EXEC asuser /bin/sh -c '$show' $creds/remote"
  expect creds '[ -s creds.out ] && cmp -s creds-local.out creds.out && [ "$(tally creds b spawned)" = 1 ]' "$(tr '\n' ' ' < creds.out)"
  rm -rf "$creds"

  # An exec that fails leaves the caller's path as it was, and its slot is free when the member stops.
  # A bare name runs the file in the cwd, as the kernel finds it, not one on PATH.
  mkdir -p bare pathbin
  printf '#!/bin/sh\necho ran-cwd-xyz\n' > bare/xyz
  printf '#!/bin/sh\necho ran-PATH-xyz\n' > pathbin/xyz
  chmod +x bare/xyz pathbin/xyz
  hub bare --cpus 5,1 -- /bin/sh -c "cd $DIR/bare && PATH=$DIR/pathbin:/bin $EXEC bare xyz"
  expect bare '[ "$(cat bare.out)" = ran-cwd-xyz ] && [ "$(tally bare b spawned)" = 1 ]' "$(cat bare.out)"
  hub exec-empty --cpus 5,1 -- "$EXEC" empty "$EXEC"
  expect exec-empty '[ "$(cat exec-empty.rc)" = 2 ] && [ "$(tally exec-empty b spawned)" = 0 ]' \
    "status=$(cat exec-empty.rc) remote=$(tally exec-empty b spawned)"
  for mode in badflag execcheck eagain e2big e2big2; do
    hub "exec-$mode" --cpus 5,1 -- /bin/sh -c "$EXEC $mode"
    expect "exec-$mode" 'grep -q "buf-after=\"/bin/true\"" exec-$mode.out && [ "$(tally exec-$mode a outstanding)" = 0 ]' \
      "$(cat exec-$mode.out) outstanding=$(tally exec-$mode a outstanding)"
  done
  # A vfork child's failed exec, then its pid reused: the parent's memory is never written. Lowers pid_max, so last.
  max=$(cat /proc/sys/kernel/pid_max)
  echo 4096 > /proc/sys/kernel/pid_max
  hub exec-reuse --cpus 5,1 -- /bin/sh -c "$EXEC reuse"
  echo "$max" > /proc/sys/kernel/pid_max
  expect exec-reuse 'grep -q "buf-after-failed-exec=\"/bin/true\"" exec-reuse.out && grep -q "parent buf now \"CLOBBERME-parent-data\"" exec-reuse.out' \
    "$(tr '\n' ' ' < exec-reuse.out)"
fi

echo "proof failures=$failures"
