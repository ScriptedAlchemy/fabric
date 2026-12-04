"""Prepare the pinned MF browser-runtime workload without installing packages.

python3 mf-runtime-build.py CORE_CHECKOUT NATIVE_ESBUILD LINUX_ARM64_ESBUILD_TGZ OUTPUT
The npm tarball is @esbuild/linux-arm64@0.28.1; its integrity is pinned below.
"""
import base64
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

REVISION = "b554a6fa98cbf0798edd8c4dbee214866335654a"
SRI = "yHs+0uc8+nvEAfAfxrWQKK5peSNzBc4PegcMO0EJ2hT71uA7vB8Ihg2e77R2P7SG5uYjPbHlLLmve4LLLRCf0g=="
BUNDLE = "c560e90f83625680acaf3bc5198a2c6713b24f33a1af84008ed8a2b844ea329f"


def prepare(checkout, native, linux_tar, output):
    if base64.b64encode(hashlib.sha512(linux_tar.read_bytes()).digest()).decode() != SRI:
        raise ValueError("Linux esbuild npm tarball does not match the pinned lockfile")
    if subprocess.check_output([native, "--version"], text=True).strip() != "0.28.1":
        raise ValueError("Native esbuild 0.28.1 required")
    roots = [f"packages/{package}/src" for package in ("runtime", "runtime-core", "error-codes", "sdk")]
    source = subprocess.check_output(["git", "-C", checkout, "archive", REVISION, *roots])
    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        with tarfile.open(fileobj=io.BytesIO(source)) as tree:
            tree.extractall(work, filter="data")
        (work / "esbuild").symlink_to(native)
        script = Path(__file__).with_suffix(".sh")
        subprocess.run(["sh", script], cwd=work, check=True)
        if hashlib.sha256((work / "runtime.js").read_bytes()).hexdigest() != BUNDLE:
            raise ValueError("Native esbuild generated unexpected browser bundle")
        paths = sorted(json.loads((work / "runtime-meta.json").read_text())["inputs"])
        if len(paths) != 70 or any(not p.startswith(tuple(r + "/" for r in roots)) for p in paths):
            raise ValueError("Unexpected runtime dependency graph")
        with tarfile.open(linux_tar) as pkg:
            linux = work / "esbuild-linux"
            with pkg.extractfile("package/bin/esbuild") as src, linux.open("xb") as dst:
                shutil.copyfileobj(src, dst)
        members = [("esbuild", linux), ("build.sh", script)] + [(p, work / p) for p in paths]
        with tempfile.NamedTemporaryFile(dir=output.parent) as staged:
            with gzip.GzipFile(filename="", fileobj=staged, mode="wb", mtime=0, compresslevel=2) as zipped:
                with tarfile.open(fileobj=zipped, mode="w|", format=tarfile.USTAR_FORMAT) as archive:
                    for name, path in members:
                        info = tarfile.TarInfo(name)
                        info.mode = 0o755 if name in ("esbuild", "build.sh") else 0o644
                        info.size = path.stat().st_size
                        with path.open("rb") as src:
                            archive.addfile(info, src)
            staged.flush()
            os.link(staged.name, output)


if __name__ == "__main__":
    if len(sys.argv) != 5:
        sys.exit(__doc__)
    prepare(*(Path(arg).resolve() for arg in sys.argv[1:]))
