/// <reference path="../../../packages/guest/src/bundle.d.ts" />
declare module "unkernel_remote/machine" {
  export const boot: typeof import("../../../packages/guest/src/exposes/machine.ts").boot;
  export const run: typeof import("../../../packages/guest/src/exposes/machine.ts").run;
  export const capabilities: typeof import("../../../packages/guest/src/exposes/machine.ts").capabilities;
}
