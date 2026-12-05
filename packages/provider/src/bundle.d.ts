// The provider bundle resolves this to the generated Unkernel SDK.
declare module "#unkernel-core" {
  export function moduleIsMemory64(module: WebAssembly.Module): boolean;
}
declare const __UNKERNEL_BANKED_IMAGE__: { name: string; digest: string; cpus: number } | null;
