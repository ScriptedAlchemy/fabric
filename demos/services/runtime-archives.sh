#!/bin/sh
# Run inside the ARM64 node:26.13.1-bookworm image with /out mounted.
set -eu
for lang in python node; do
  root=$(mktemp -d)
  mkdir -p "$root/runtime/lib" "$root/runtime/bin"
  case "$lang" in
    python) bin=/usr/bin/python3.11
      cp -a /usr/lib/python3.11 "$root/runtime/lib/"
      ;;
    node) bin=/usr/local/bin/node ;;
  esac
  cp "$bin" "$root/runtime/bin/"
  ldd "$bin" | awk '$2 == "=>" && $3 ~ /^\// { print $3 } $1 ~ /^\// { print $1 }' |
    while read -r lib; do cp -L "$lib" "$root/runtime/lib/"; done
  if [ "$lang" = python ]; then
    cp -L /usr/lib/aarch64-linux-gnu/libssl.so.3 /usr/lib/aarch64-linux-gnu/libcrypto.so.3 "$root/runtime/lib/"
  fi
  tar -C "$root" -czf "/out/$lang.tgz" runtime
  rm -rf "$root"
done
