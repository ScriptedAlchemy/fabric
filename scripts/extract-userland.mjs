// Copy the base initramfs, command line and data disk template out of the
// published bundle, so a rebuilt kernel can be bundled with the same userland.
//   node scripts/extract-userland.mjs <unkernel.wasm> <outdir>
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [bundle, out] = process.argv.slice(2);
const module = new WebAssembly.Module(readFileSync(bundle));
mkdirSync(out, { recursive: true });
for (const [name, file] of [
  ["unkernel.initrd", "initrd.cpio.gz"],
  ["unkernel.cmdline", "cmdline.txt"],
  ["unkernel.datadisk", "kwdata.kwsparse.gz"],
]) {
  const [section] = WebAssembly.Module.customSections(module, name);
  if (!section) throw new Error(`${bundle} has no ${name} section`);
  writeFileSync(join(out, file), new Uint8Array(section));
  console.log(name, section.byteLength);
}
