// These imports and definitions are supplied by the Rsbuild environments.
declare module "#unkernel-fabric" {
  export const boot: typeof import("./node.ts").boot;
  export const capabilities: typeof import("./node.ts").capabilities;
  export const hostName: string;
  export const readAsset: typeof import("./assets.ts").readAsset;
  export const remoteBase: typeof import("./assets.ts").remoteBase;
  export const FabricUnavailableError: typeof import("./errors.ts").FabricUnavailableError;
  export const runLinuxImage: typeof import("./linux-image.ts").runLinuxImage;
  export const probeNativeJob: typeof import("./native-job.ts").probeNativeJob;
  export const runNativeJob: typeof import("./native-job.ts").runNativeJob;
}
declare module "#unkernel-sdk" {
  export { createKernel } from "unkernel";
}
declare module "#unkernel-saved-state" {
  const asset: string;
  export default asset;
}

declare const __UNKERNEL_BUNDLED_SMP_ASSET__: string;
declare const __UNKERNEL_BUNDLED_CPU_LIMIT__: number;
declare let __webpack_public_path__: string;
declare const __webpack_require__: undefined | ((id: string) => unknown) & {
  initContainer?: (scope: unknown, initScope: unknown, options?: { plugins?: { name?: string; assetBase?: string }[] }) => unknown;
  federation?: { instance?: { options?: { plugins?: { name?: string; assetBase?: string }[] } } };
};
declare const __UNKERNEL_BANKED_IMAGE__: { name: string; digest: string; cpus: number } | null;
