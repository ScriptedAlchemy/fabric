// Declare a shared memory64 import and compile it without allocating a memory.
const mib = Number(process.argv[2] ?? 262144);
const pages = mib * 16;
if (!Number.isSafeInteger(mib) || mib <= 0 || !Number.isSafeInteger(pages)) {
  throw new RangeError("Expected a positive integer memory size in MiB");
}

const maximum = [];
let rest = pages;
do {
  const next = Math.floor(rest / 128);
  maximum.push((rest % 128) | (next ? 0x80 : 0));
  rest = next;
} while (rest);

const memoryImport = [
  1, 3, ...Buffer.from("env"), 6, ...Buffer.from("memory"),
  2, 7, 1, ...maximum, // memory, shared i64 with maximum, minimum one page
];
const declaration = Uint8Array.from([
  0, 97, 115, 109, 1, 0, 0, 0,
  2, memoryImport.length, ...memoryImport,
]);

try {
  new WebAssembly.Module(declaration);
  console.log(`Node ${process.version} accepts a shared memory64 import with a ${mib} MiB maximum`);
} catch (error) {
  if (!(error instanceof WebAssembly.CompileError)) throw error;
  console.error(`Node ${process.version} rejected a ${mib} MiB shared memory64 import: ${error.message}`);
  process.exitCode = 1;
}
