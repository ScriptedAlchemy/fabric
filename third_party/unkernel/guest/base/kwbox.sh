#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
set -euo pipefail
. "$(dirname "$0")/../lib/env.sh"
need_zig

output="${1:?kwbox output path required}"
obj="$(mktemp -d)"
trap 'rm -rf "$obj"' EXIT
objects=()
for tool in kwvsock kwshm kwtty kw9p kwwasi kwcmd kwhotplug; do
	"${cc_guest[@]}" -c "-Dmain=${tool}_main" -o "$obj/$tool.o" "$guest/src/$tool.c"
	objects+=("$obj/$tool.o")
done
"${cc_guest[@]}" -c -DVTEST_BRIDGE_STREAM_ONLY -Dmain=vtest_bridge_main -o "$obj/vtest-bridge.o" "$root/gl/bridge/vtest-bridge.c"
"${cc_guest[@]}" -o "$output" "$guest/src/kwbox.c" "${objects[@]}" "$obj/vtest-bridge.o"
