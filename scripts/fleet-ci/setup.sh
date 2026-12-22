#!/bin/bash
# The tools of Fabric's CI runner, installed once as root on a public image:
# base: docker.io/library/node:26.15.1-trixie@sha256:92161bd46fb90ae229ff170d73c37f231bb152f52d2264b72b8ac5d00c760f21
#
# Every download is pinned here and the script reads no other file, so its own text and the base decide the result.
# npm packages, Go modules and Chromium follow the lockfiles, so a job downloads them.
# The dispatcher supplies listen.sh, job-started.sh, hook.mjs and policy: a setup must not choose its own gate.
set -euo pipefail

# The snapshot the base was built from. An older one cannot install packages for the libraries the base already has.
snapshot=20261218T000000Z
go=1.27.5 runner=2.339.1 unkernel=0.3.0-261208-e33fa0c
architecture=$(dpkg --print-architecture)
case $architecture in
  amd64)
    go_sha256=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
    runner_file=x64 runner_sha256=54f810059f43463d2caf9d57fec2fc04fab8f57fd207c6d77be57ff7f07ba11f
    # The cross compiler for the other architecture's Span shims, and what Chromium loads.
    packages=(gcc-aarch64-linux-gnu libc6-dev-arm64-cross
      fonts-liberation fonts-noto-color-emoji libasound2t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64
      libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libwayland-client0
      libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2) ;;
  arm64)
    go_sha256=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb
    runner_file=arm64 runner_sha256=e281e58381a03c67a5f4387b0323ac57c879e24872a46e14570b1ef0690f49d0
    packages=(gcc-x86-64-linux-gnu libc6-dev-amd64-cross) ;;
  *) echo "No runner tools for $architecture." >&2; exit 1 ;;
esac
# buildah, crun and netavark build the guest images in a job, which has no Docker. The preview job uses gh and jq.
packages+=(bash buildah build-essential ca-certificates crun curl e2fsprogs gh git gzip iproute2 jq libicu76 libkrb5-3
  libssl3t64 libunwind8 netavark
  libibverbs-dev librdmacm-dev openssl pkg-config procps python3 tar unzip util-linux xz-utils zlib1g zstd)

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# download URL SHA256 FILE
download() {
  curl -fsSL --retry 5 --retry-all-errors --connect-timeout 20 --speed-limit 1024 --speed-time 60 "$1" -o "$3"
  echo "$2  $3" | sha256sum -c --quiet -
}

install_go() {
  download "https://go.dev/dl/go$go.linux-$architecture.tar.gz" "$go_sha256" "$work/go.tar.gz"
  tar -xzf "$work/go.tar.gz" -C /usr/local --no-same-owner
}

install_runner() {
  download "https://github.com/actions/runner/releases/download/v$runner/actions-runner-linux-$runner_file-$runner.tar.gz" \
    "$runner_sha256" "$work/runner.tar.gz"
  mkdir "$work/runner"
  tar -xzf "$work/runner.tar.gz" -C "$work/runner" --no-same-owner ./bin ./externals
}

# The guest images the unkernel package downloads on first use, so a test needs no network for them.
install_unkernel() {
  local from=https://github.com/pithings/unkernel/releases/download/v$unkernel to=/opt/unkernel/v$unkernel
  mkdir -p "$to"
  download "$from/distros.json" 554f32e33ef7ef61e9076c16dc86c3a6911f43fe7097c660376d00852fd9fcb6 "$to/distros.json"
  download "$from/alpine.erofs" dc82c43f120ba8e0ff9444dc80da489519c8e97fcd9c979b99630e12f297046a "$to/alpine.erofs"
}

# The snapshot's signed indexes name the digest of every package, so pinning the indexes pins the packages.
install_packages() {
  local base lists=/var/lib/apt/lists/snapshot.debian.org_archive
  base=$(grep -ho 'snapshot\.debian\.org/archive/debian\(-security\)\?/[0-9]*T[0-9]*Z' /etc/apt/sources.list.d/* | sed 's|.*/||' | sort -u | paste -sd ' ')
  if [ "$base" != "$snapshot" ]; then
    echo "The base image was built from Debian snapshot '$base', not $snapshot. Set the snapshot and its three digests to match." >&2
    return 1
  fi
  rm -f /etc/apt/sources.list.d/*
  printf 'deb [check-valid-until=no] http://snapshot.debian.org/archive/%s/%s %s main\n' \
    debian "$snapshot" trixie debian "$snapshot" trixie-updates debian-security "$snapshot" trixie-security > /etc/apt/sources.list
  apt-get -qq -o Acquire::Retries=5 update
  sha256sum -c --quiet - <<EOF
bfacad4ca61899ce20d4a0d439f29339f66541561b67506364efb88e27dee870  ${lists}_debian_${snapshot}_dists_trixie_InRelease
4d0ac917d1bc088ab2e6ed2cacb58b87aadb9f19352e3543f80fef76fefa115d  ${lists}_debian_${snapshot}_dists_trixie-updates_InRelease
1b3de5bf429f8d0cb1408dfee43717c288725dcb1c28f223288f822ead80bd5f  ${lists}_debian-security_${snapshot}_dists_trixie-security_InRelease
EOF
  DEBIAN_FRONTEND=noninteractive apt-get -qq -o Acquire::Retries=5 install -y --no-install-recommends "${packages[@]}"
  apt-get clean
  rm -rf /var/lib/apt/lists/*
}

# Side by side, because each mostly waits for its own server. A bare `wait` would hide a failure.
jobs=()
for step in packages go runner unkernel; do
  "install_$step" > "$work/$step.log" 2>&1 & jobs+=("$step:$!")
done
failed=
for job in "${jobs[@]}"; do
  wait "${job#*:}" || { failed=1; echo "Installing ${job%%:*} failed:" >&2; tail -n 40 "$work/${job%%:*}.log" >&2; }
done
[ -z "$failed" ]

useradd --uid 1001 --create-home --shell /bin/bash runner
mv "$work/runner/bin" "$work/runner/externals" /home/runner/
# The runner owns these, so a job that locks a newer unkernel can still download its images there.
chown -R runner:runner /home/runner /opt/unkernel

cat > /etc/environment <<EOF
PATH=/usr/local/go/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
UNKERNEL_CACHE_DIR=/opt/unkernel
EOF

# Both compilers link a static program, and every tool starts.
export PATH=/usr/local/go/bin:$PATH
for target in aarch64 x86_64; do
  printf 'int main(void) { return 0; }\n' | "$target-linux-gnu-gcc" -static -x c - -o "$work/linked"
done
node -v; npm -v; go version; buildah --version; crun --version; gh --version; jq --version; zstd --version
setpriv --reuid=runner --regid=runner --init-groups env HOME=/home/runner /home/runner/bin/Runner.Listener --version
rm -rf /home/runner/_diag
