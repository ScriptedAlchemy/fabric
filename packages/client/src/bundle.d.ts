// Rsbuild supplies the platform adapter and provider URL in the compute expose.
declare module "#unkernel-fabric" {
  export function remoteBase(): URL;
}
declare const __UNKERNEL_PROVIDER_URL__: string;
