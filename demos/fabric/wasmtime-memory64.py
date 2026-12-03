"""Sparse 200 GiB engine and link probe. Requires wasmtime==51.0.0."""
import argparse
import hashlib
import json
from pathlib import Path

import wasmtime as wt


def uleb(data, pos):
    value = 0
    for shift in range(0, 70, 7):
        byte = data[pos]
        pos += 1
        value |= (byte & 0x7f) << shift
        if byte < 128:
            return value, pos
    raise ValueError("invalid unsigned LEB128")


def encode_uleb(value):
    digits = bytearray()
    while value >= 128:
        digits.append(128 | (value & 0x7f))
        value >>= 7
    digits.append(value)
    return digits


def widen_kernel(kernel, pages):
    # The validated Unkernel SMP bundle imports env.memory first.
    pos = 8
    while pos < len(kernel):
        section = kernel[pos]
        size, body = uleb(kernel, pos + 1)
        end = body + size
        if section == 2:
            count, item = uleb(kernel, body)
            prefix = b"\x03env\x06memory\x02\x07"  # memory with maximum, shared, i64
            if not count or not kernel.startswith(prefix, item):
                raise ValueError("expected the Unkernel shared memory64 import")
            _, maximum_at = uleb(kernel, item + len(prefix))
            maximum, next_item = uleb(kernel, maximum_at)
            if maximum != 262144 or pages <= maximum:
                raise ValueError("expected the stock 16 GiB memory64 import")
            new_body = kernel[body:maximum_at] + encode_uleb(pages) + kernel[next_item:end]
            return kernel[:pos + 1] + encode_uleb(len(new_body)) + new_body + kernel[end:]
        pos = end
    raise ValueError("no Wasm import section")


def probe(kernel, output):
    config = wt.Config()
    config.wasm_threads = True
    config.shared_memory = True
    config.wasm_memory64 = True
    engine = wt.Engine(config)
    store = wt.Store(engine)
    linker = wt.Linker(engine)
    pages = 200 * 1024**3 // 65536
    size = pages * 65536
    owner = wt.Module(engine, f'''(module
        (memory (export "memory") i64 {pages} {pages} shared)
        (func (export "write") (param i64 i64) local.get 0 local.get 1 i64.atomic.store)
        (func (export "read") (param i64) (result i64) local.get 0 i64.atomic.load))''')
    client = wt.Module(engine, f'''(module
        (import "env" "memory" (memory i64 {pages} {pages} shared))
        (func (export "add") (param i64 i64) (result i64)
            local.get 0 local.get 1 i64.atomic.rmw.add))''')
    instance = wt.Instance(store, owner, [])
    linker.define_instance(store, "env", instance)
    exports = instance.exports(store)
    add = linker.instantiate(store, client).exports(store)["add"]
    if exports["memory"].data_len() != size:
        raise ValueError("unexpected shared memory size")
    for offset, value in [(0, 31), (size - 8, 53)]:
        exports["write"](store, offset, value)
        if add(store, offset, 111) != value or exports["read"](store, offset) != value + 111:
            raise ValueError(f"shared atomic mismatch at {offset}")

    original = wt.Module(engine, kernel)
    # These imports exist only to test linkage. No guest entry point is called.
    linker.define_unknown_imports_as_traps(original)
    try:
        linker.instantiate(store, original)
    except wt.WasmtimeError as error:
        if "env::memory" not in str(error) or "262144" not in str(error):
            raise
    else:
        raise ValueError("stock kernel unexpectedly accepted a 200 GiB memory")

    widened = widen_kernel(kernel, pages)
    linker.instantiate(store, wt.Module(engine, widened))
    if output:
        with output.open("xb") as file:
            try:
                file.write(widened)
                file.flush()
            except BaseException:
                output.unlink(missing_ok=True)
                raise
    print(json.dumps({
        "bytes": size, "atomicOffsets": [0, size - 8], "valuesReadBack": [142, 164],
        "stockKernelSha256": hashlib.sha256(kernel).hexdigest(),
        "widenedKernelSha256": hashlib.sha256(widened).hexdigest(),
        "stockImportMaxPages": 262144, "widenedImportMaxPages": pages,
        "hostFunctionsStubbed": sum(isinstance(i.type, wt.FuncType) for i in original.imports),
        "widenedKernelInstantiated": True, "guestBooted": False,
    }))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("kernel", type=Path)
    parser.add_argument("--output", type=Path, help="new path for the verified Wasmtime-only kernel")
    args = parser.parse_args()
    probe(args.kernel.read_bytes(), args.output)
