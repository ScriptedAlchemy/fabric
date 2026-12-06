// The guest filesystem interface and its host-directory adapter, so a provider
// serves a directory without depending on the kernel SDK itself.
export { nodeFs } from "unkernel/node";
export type { Fs, FsAttr, FsFile, FsSetAttr } from "unkernel";
