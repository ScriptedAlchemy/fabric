#!/usr/bin/env python3
"""Prepare a sparse ext4 disk for the AArch64 Rspack guest build."""
import argparse
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile

REVISION = "07c8868736de8abeb1706f99b1ad2f2ce4d893e7"
REPOSITORY = "https://github.com/web-infra-dev/rspack"
TARGET = "aarch64-unknown-linux-gnu"
NIGHTLY = "nightly-2026-11-13"
PACKAGES = "build-essential git make cmake pkg-config libssl-dev perl bash coreutils dash tar".split()
SYSTEM_PATH = "/usr/bin:/bin:/usr/sbin:/sbin"
PACKAGE_DIRS = ("/usr/bin/", "/usr/lib/", "/lib/", "/bin/", "/usr/include/",
                "/usr/libexec/", "/usr/share/git-core/", "/usr/share/cmake",
                "/usr/share/perl", "/usr/share/pkgconfig/")


def capture(*argv, env):
    return subprocess.check_output(argv, text=True, env=env).strip()


def stage_file(src, dst):
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)
    return dst


def stage_tree(src, dst):
    shutil.copytree(src, dst, copy_function=stage_file, symlinks=True)


def stage_system(root, env):
    database = capture("dpkg-query", "-W", "-f=${Package}\t${Architecture}\t${db:Status-Status}\n", env=env)
    installed = {}
    for line in database.splitlines():
        name, arch, status = line.split("\t")
        if arch in ("arm64", "all") and status == "installed":
            installed[name] = name + ":" + arch
    missing = sorted(set(PACKAGES) - installed.keys())
    if missing:
        raise ValueError("Install missing host packages: sudo apt-get install " + " ".join(missing))
    output = capture("apt-cache", "depends", "--recurse", "--installed", "--no-recommends", "--no-suggests",
                     "--no-conflicts", "--no-breaks", "--no-replaces", "--no-enhances", *PACKAGES, env=env)
    packages = sorted({line.partition(":")[0] for line in output.splitlines()} & installed.keys())
    paths = capture("dpkg-query", "-L", *(installed[pkg] for pkg in packages), env=env).splitlines()

    def stage(path):
        src = Path(path)
        # Resolve the host parent, preserving the final link. Never write through an absolute guest symlink.
        dst = root / (src.parent.resolve() / src.name).relative_to("/")
        if os.path.lexists(dst):
            return
        dst.parent.mkdir(parents=True, exist_ok=True)
        if src.is_symlink():
            dst.symlink_to(os.readlink(src))
        elif src.is_dir():
            dst.mkdir()
        elif src.is_file():
            stage_file(src, dst)

    for link in ("bin", "sbin", "lib"):
        (root / link).symlink_to("usr/" + link)
    for path in sorted(set(paths)):
        if path.startswith(PACKAGE_DIRS):
            stage(path)
    # update-alternatives links for cc, sh and related tools need not appear in dpkg-query -L.
    for name in "sh env cc c++ gcc g++ ld as ar ranlib git git-upload-pack make cmake pkg-config".split():
        path = Path("/usr/bin") / name
        if not path.is_file():
            raise ValueError("Missing GNU build tool: " + str(path))
        while path.is_symlink():
            stage(path)
            path = path.parent / os.readlink(path)
        stage(path)


def prepare(args):
    dest = args.output.absolute()
    if os.path.lexists(dest):
        raise ValueError("Output already exists: " + str(dest))
    if not dest.parent.is_dir():
        raise ValueError("Output directory does not exist: " + str(dest.parent))
    if args.size_gib <= 0:
        raise ValueError("--size-gib must be positive")
    if platform.system() != "Linux" or platform.machine() != "aarch64" or not Path("/etc/os-release").is_file():
        raise ValueError("Run on an AArch64 Ubuntu host with the GNU build packages installed")
    os_release = Path("/etc/os-release").read_text()
    if not re.search(r'^ID="?ubuntu"?$', os_release, re.MULTILINE):
        raise ValueError("Run on AArch64 Ubuntu")
    for name in ["git", "tar", "apt-cache", "dpkg-query", "mkfs.ext4", "e2fsck"]:
        if not shutil.which(name, path=SYSTEM_PATH):
            raise ValueError("Missing " + name + ". Install git, tar, apt, dpkg and e2fsprogs on the host")
    toolchain = args.toolchain.resolve()
    install = "rustup toolchain install " + NIGHTLY + " --profile minimal"
    if not all((toolchain / "bin" / name).is_file() for name in ["rustc", "cargo"]):
        raise ValueError("Missing pinned toolchain. Run " + install + " or pass --toolchain PATH")
    with tempfile.TemporaryDirectory(prefix=".rspack-disk-", dir=dest.parent) as temp:
        work = Path(temp)
        root = work / "root"
        root.mkdir()
        home = work / "host-home"
        home.mkdir()
        env = {"PATH": SYSTEM_PATH, "HOME": str(home), "LANG": "C", "GIT_CONFIG_NOSYSTEM": "1",
               "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_TERMINAL_PROMPT": "0"}
        info = capture(toolchain / "bin/rustc", "-Vv", env=env)
        if ("host: " + TARGET) not in info.splitlines() or not info.startswith("rustc 1.102.0-nightly (8eb778d04 2026-11-12)"):
            raise ValueError("Expected the AArch64 " + NIGHTLY + " compiler. Run " + install)
        print(info.splitlines()[0], flush=True)
        stage_system(root, env)
        for folder in ["dev", "sys", "proc", "tmp", "home", "etc", "work"]:
            (root / folder).mkdir(exist_ok=True)
        (root / "tmp").chmod(0o1777)
        (root / "etc/passwd").write_text("root:x:0:0:root:/home:/bin/sh\n")
        (root / "etc/profile").write_text(
            "export PATH=/toolchain/bin:/usr/bin:/bin HOME=/home LANG=C\n"
            "export CARGO_HOME=/cargo CARGO_NET_OFFLINE=true CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 GIT_CONFIG_NOSYSTEM=1\n")

        mirror = root / "upstream.git"
        git = ["git", "-C", str(mirror)]
        subprocess.run(["git", "init", "--bare", "--template=", str(mirror)], env=env, check=True)
        subprocess.run([*git, "fetch", "--no-tags", "--depth=1", REPOSITORY, REVISION], env=env, check=True)
        subprocess.run([*git, "update-ref", "refs/heads/main", "FETCH_HEAD"], env=env, check=True)
        subprocess.run([*git, "symbolic-ref", "HEAD", "refs/heads/main"], env=env, check=True)
        if capture(*git, "rev-parse", "HEAD", env=env) != REVISION or capture(*git, "rev-list", "--count", "HEAD", env=env) != "1":
            raise ValueError("Unexpected revision or depth in Rspack mirror")
        manifests = work / "manifests"
        manifests.mkdir()
        with subprocess.Popen([*git, "archive", "HEAD", "Cargo.toml", "Cargo.lock", "crates", "xtask", ".cargo"],
                              stdout=subprocess.PIPE, env=env) as archive:
            subprocess.run(["tar", "-xf", "-", "-C", str(manifests)], stdin=archive.stdout, env=env, check=True)
            if archive.wait():
                raise ValueError("Could not stage Rspack workspace manifests")
        cache = work / "cargo"
        subprocess.run([toolchain / "bin/cargo", "fetch", "--locked", "--target", TARGET], check=True, cwd=manifests,
                       env={**env, "PATH": str(toolchain / "bin") + ":" + SYSTEM_PATH, "CARGO_HOME": str(cache)})
        for folder in ["bin", "lib", "libexec"]:
            if (toolchain / folder).is_dir():
                stage_tree(toolchain / folder, root / "toolchain" / folder)
        for folder in ["registry/cache", "registry/index"]:
            stage_tree(cache / folder, root / "cargo" / folder)
        if (cache / "git/db").exists():
            stage_tree(cache / "git/db", root / "cargo/git/db")

        image = work / "disk.img"
        with image.open("xb") as f:
            os.fchmod(f.fileno(), 0o600)
            f.truncate(args.size_gib * 1024**3)
        subprocess.run(["mkfs.ext4", "-q", "-F", "-L", "RSPACK", "-m", "0", "-d", root, image], check=True, env=env)
        subprocess.run(["e2fsck", "-fn", image], check=True, env=env)
        os.link(image, dest)  # Publish without replacing a concurrent creator's disk.
    st = dest.stat()
    print(f"{dest}: {st.st_size} logical bytes, {st.st_blocks * 512} allocated bytes")


def main():
    rustup = Path(os.environ.get("RUSTUP_HOME", Path.home() / ".rustup"))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="new ext4 image path")
    parser.add_argument("--size-gib", type=int, default=20, help="logical disk size in GiB (default 20)")
    parser.add_argument("--toolchain", type=Path, default=rustup / "toolchains" / (NIGHTLY + "-" + TARGET),
                        help="installed AArch64 nightly-2026-11-13 toolchain directory")
    args = parser.parse_args()
    try:
        prepare(args)
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"{parser.prog}: {error}\n")


if __name__ == "__main__":
    main()
