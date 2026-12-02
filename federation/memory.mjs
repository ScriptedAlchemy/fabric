export function int32View({ buffer, byteOffset, byteLength }) {
  return new Int32Array(buffer, byteOffset, byteLength / Int32Array.BYTES_PER_ELEMENT);
}

export { serveQuiescentMemory } from "./memory-provider.mjs";
