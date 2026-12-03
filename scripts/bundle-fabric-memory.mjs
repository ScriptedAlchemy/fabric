// Read the linker's constant globals without instantiating kernel code or RAM.
import { appendFileSync, readFileSync } from "node:fs";
import { sections } from "../third_party/unkernel/kernel/tools/bundle.mjs";

const path = process.argv[2], wasm = readFileSync(path), entries = sections(wasm);
const globals = entries.find(s => s.id === 6), exports = entries.find(s => s.id === 7);
let pos = exports.start + 1;
function uleb() {
  let n = 0, factor = 1, byte;
  do { byte = wasm[pos++]; n += (byte & 127) * factor; factor *= 128; } while (byte & 128);
  return n;
}
uleb();
const count = uleb(), wanted = [];
for (let i = 0; i < count; i++) {
  const start = pos, size = uleb(), name = wasm.toString("utf8", pos, pos + size);
  pos += size;
  const kind = wasm[pos++];
  uleb();
  if (kind === 3 && ["_end", "__wasm_init_memory_flag"].includes(name)) wanted.push(wasm.subarray(start, pos));
}
if (wanted.length !== 2) throw new Error("Missing fabric kernel memory bounds");
const body = Buffer.concat([Buffer.from([wanted.length]), ...wanted]);
const inert = Buffer.concat([wasm.subarray(0, 8), wasm.subarray(globals.start, globals.end), Buffer.from([7, body.length]), body]);
const values = new WebAssembly.Instance(new WebAssembly.Module(inert)).exports;
const align = n => Math.ceil(n / 4096) * 4096;
const low = Math.max(align(Number(values._end.value)), Number(values.__wasm_init_memory_flag.value) + 4);
const initrd = WebAssembly.Module.customSections(new WebAssembly.Module(wasm), "unkernel.initrd")[0];
if (!initrd) throw new Error("Missing bundled initrd");
const name = Buffer.from("unkernel.fabric-memory");
const fields = [1, 16 * 1048576, low, align(initrd.byteLength), 9 * 1048576];
const shape = Buffer.alloc(fields.length * 4);
fields.forEach((value, i) => shape.writeUInt32LE(value, 4 * i));
appendFileSync(path, Buffer.concat([Buffer.from([0, 1 + name.length + shape.length, name.length]), name, shape]));
