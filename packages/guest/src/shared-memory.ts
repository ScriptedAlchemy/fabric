import { types } from "node:util";
import type { ModuleFederationRuntimePlugin } from "@module-federation/enhanced/runtime";

interface SharedRegion {
  buffer: SharedArrayBuffer;
  byteOffset: number;
  byteLength: number;
}

export function int32View({ buffer, byteOffset, byteLength }: SharedRegion) {
  return new Int32Array(buffer, byteOffset, byteLength / Int32Array.BYTES_PER_ELEMENT);
}

export function sharedMemoryPlugin(regions: Readonly<Record<string, ArrayBufferView>>): ModuleFederationRuntimePlugin {
  const shares = Object.fromEntries(Object.entries(regions).map(([name, view]) => {
    if (!name.startsWith("memory/") || name === "memory/") {
      throw new TypeError("Shared memory names must start with memory/");
    }
    if (!ArrayBuffer.isView(view) || !types.isSharedArrayBuffer(view.buffer)) {
      throw new TypeError(`Shared memory ${name} needs a SharedArrayBuffer view`);
    }

    const region = Object.freeze({
      buffer: view.buffer,
      byteOffset: view.byteOffset,
      byteLength: view.byteLength,
    });
    return [name, { version: "1.0.0", scope: "server-memory", lib: () => region }];
  }));

  return {
    name: "unkernel_shared_memory",
    apply() {
      return {
        beforeInit(args) {
          return {
            ...args,
            userOptions: {
              ...args.userOptions,
              shared: { ...args.userOptions.shared, ...shares },
            },
          };
        },
        beforeLoadShare({ pkgName }) {
          if (pkgName.startsWith("memory/") && !Object.hasOwn(shares, pkgName)) {
            throw new Error(`Unknown shared memory region ${pkgName}`);
          }
        },
      };
    },
  };
}
