#!/bin/bash
# Build a read-only ARM64 userspace for the coherent guest from the measured offline fixture.
set -euo pipefail
if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then echo "Usage: $0 t3.tar.zst new-image.ext4 [expected-archive-sha256]" >&2; exit 2; fi
archive=$1
out=$2
expected=${3:-76f67107be82e3ccd34d196e6ade7cba0c46097c4ce990c987787029d550b5b4}
[[ "$expected" =~ ^[a-f0-9]{64}$ ]] || { echo "Expected a SHA-256 digest" >&2; exit 2; }
if [ -e "$out" ] || [ -L "$out" ]; then echo "Output image already exists" >&2; exit 2; fi
printf '%s  %s\n' "$expected" "$archive" | shasum -a 256 -c -
base=node@sha256:893ea48106e988a5f91e69629d6472600daa9d0494adf7db87eb0b886ce82255
stage=$(mktemp -d "$(dirname -- "$out")/.t3-disk.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
zstd -dc -- "$archive" | docker run --rm -i --network none --platform linux/arm64 \
    -v "$(cd "$stage" && pwd):/output" "$base" bash -euc '
test "$(node --version)" = v26.13.1
root=$(mktemp -d)
mkdir -p "$root"/{opt,dev,sys,tmp,proc,etc,bin}
tar -xf - -C "$root/opt"
cd /
for tool in /usr/local/bin/node /bin/sh /bin/bash /usr/bin/{env,git,git-upload-pack,date,cp,ln,mkdir,dirname,mktemp,rm,sleep,cat,uname,sed,readlink,basename,tr,find,xargs,realpath}; do
    cp --parents -L "$tool" "$root"
    ldd "$tool" | awk "{for (i=1;i<=NF;i++) if (\$i ~ /^\\//) print \$i}" | sort -u | xargs -r -I{} cp -n --parents -L {} "$root"
done
cp -a --parents /usr/lib/git-core /usr/share/git-core "$root"
cp /etc/{passwd,group} "$root/etc"
truncate -s 3G /output/data.ext4
mkfs.ext4 -q -F -d "$root" /output/data.ext4
chmod 644 /output/data.ext4
'
# Publish without replacing an existing disk (the stage is on the same filesystem).
ln "$stage/data.ext4" "$out"
