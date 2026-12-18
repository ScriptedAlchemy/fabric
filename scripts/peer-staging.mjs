import { shellQuote } from "./shell-quote.mjs";

const makeDirectory = `import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const { fabricHome } = await import(pathToFileURL('packages/provider/src/provider-identity.ts'));
const { stagingDirectory } = await import(pathToFileURL('packages/cli/src/staging.ts'));
const [label] = process.argv.slice(1);
process.stdout.write(await mkdtemp(join(await stagingDirectory(fabricHome(), label), 'peer-')));`;

export function peerJoinCommand({ build, node = "node", cli, imageDir, label, name, listen }) {
  const script = `set -euo pipefail
umask 077
cd -- ${shellQuote(build)}
dir=
pid=
cleanup() {
  local status=$? forced=0
  trap '' PIPE INT TERM HUP
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || :
    for ((i=0; i<50; i++)); do kill -0 "$pid" 2>/dev/null || break; sleep .1; done
    if kill -0 "$pid" 2>/dev/null; then
      forced=1
      kill -KILL "$pid" 2>/dev/null || :
    fi
    wait "$pid" 2>/dev/null || :
  fi
  if [ -n "$dir" ] && rm -rf -- "$dir"; then
    echo "peer cleanup complete" || :
  elif [ -n "$dir" ]; then
    status=1
  fi
  if [ "$forced" = 1 ]; then
    echo "peer provider needed SIGKILL" >&2 || :
    if [ "$status" = 0 ]; then status=1; fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 143' INT TERM HUP
dir=$(${shellQuote(node)} --input-type=module -e ${shellQuote(makeDirectory)} ${shellQuote(label)})
IFS= read -r invite
printf %s "$invite" | base64 -d > "$dir/invite"
export FABRIC_HOME="$dir/home" FABRIC_NATIVE_IMAGE_DIR=${shellQuote(imageDir)}
mkdir -- "$FABRIC_HOME"
unset UNKERNEL_BUILD_DIR
${shellQuote(node)} ${shellQuote(cli)} join --invite-file "$dir/invite" --name ${shellQuote(name)} --listen ${shellQuote(listen)} --no-announce </dev/null &
pid=$!
caller_still_connected() {
  local status
  if IFS= read -r -t 1; then return 1; else status=$?; fi
  [ "$status" -gt 128 ]
}
while kill -0 "$pid" 2>/dev/null; do
  caller_still_connected || exit 0
done
exited=$pid
pid=
wait "$exited"
echo "peer provider exited before caller shutdown" >&2
exit 1
`;
  return `bash -c ${shellQuote(script)}`;
}

export function peerCleanedUp({ code, stdout, stderr }) {
  return code === 0 && stdout.split("\n").includes("peer cleanup complete") && !stderr.includes("peer provider needed SIGKILL");
}
