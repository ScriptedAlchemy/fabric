// Mark a kernel bundle as built with the late CPU bring-up trigger
// (/proc/kw_cpu_online): append the `unkernel.cpu-online` custom section,
// one little-endian uint32 holding the trigger's version (2 permits cold starts after a restore).
import { appendFileSync } from "node:fs";

const name = Buffer.from("unkernel.cpu-online"), version = Buffer.alloc(4);
version.writeUInt32LE(2);
appendFileSync(process.argv[2], Buffer.concat([Buffer.from([0, 1 + name.length + version.length, name.length]), name, version]));
