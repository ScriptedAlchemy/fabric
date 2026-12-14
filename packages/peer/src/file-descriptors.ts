import { report } from "node:process";
import { field } from "@fabric/contract/wire";

// Reserve descriptors for transports, logs, mount roots, and temporary path operations.
// The native peer engine uses the same reserve.
const reservedDescriptors = 64;
let files = 0;

export interface FileDescriptorBudget {
  fileDescriptorLimit(): number;
  reserveFileDescriptor(): boolean;
  releaseFileDescriptor(): void;
}

let limit: number | undefined;
export const fileDescriptors: FileDescriptorBudget = {
  fileDescriptorLimit() {
    if (limit === undefined) {
      const soft = field(field(field(report.getReport(), "userLimits"), "open_files"), "soft");
      limit = typeof soft === "number" ? Math.max(0, soft - reservedDescriptors) : Infinity;
    }
    return limit;
  },
  reserveFileDescriptor() {
    if (files >= this.fileDescriptorLimit()) return false;
    files++;
    return true;
  },
  releaseFileDescriptor() { files--; },
};

export function fileDescriptorLimitMessage(limit: number) {
  return Number.isFinite(limit)
    ? `Too many open filesystem handles (limit ${limit} from RLIMIT_NOFILE minus ${reservedDescriptors} reserved descriptors)`
    : "Too many open filesystem handles (RLIMIT_NOFILE)";
}
