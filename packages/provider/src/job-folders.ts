import type { Fs, FsAttr, FsFile } from "@fabric/guest/filesystem";

type OpenFlags = Parameters<Fs["open"]>[1];
/** What a provider's own exports offer beyond the published interface. */
interface Folder extends Omit<Fs, "create" | "mkdir" | "symlink"> {
  walk?(path: string, names: string[]): Promise<FsAttr[]> | FsAttr[];
  openAttr?(path: string, flags: OpenFlags): Promise<{ file: FsFile; attr: FsAttr }>;
  create?(path: string, mode: number, options?: object): Promise<FsFile> | FsFile;
  mkdir?(path: string, mode: number, owner?: object): Promise<void> | void;
  symlink?(path: string, target: string, owner?: object): Promise<void> | void;
}

const failure = (code: string, message: string) => Object.assign(new Error(message), { code });
const directory: FsAttr = { type: "dir", mode: 0o711, size: 0 };

/**
 * One filesystem for a guest that runs many jobs. Each job's folders appear at /JOB/INDEX while the job runs. The guest
 * mounts it once, at boot, and the job launcher binds one job's folders into that job. Nothing here lists the jobs.
 */
export function jobFolders() {
  const jobs = new Map<string, readonly Folder[]>();

  /** The folder a path is in and the path inside it, or nothing for the directories above the folders. */
  function find(path: string) {
    const [, job, index, ...rest] = path.split("/");
    if (!job) return;
    const folders = jobs.get(job);
    if (!folders) throw failure("ENOENT", "No such job");
    if (index === undefined) return;
    const fs = /^(0|[1-9]\d*)$/.test(index) ? folders[Number(index)] : undefined;
    if (!fs) throw failure("ENOENT", "No such folder");
    return { fs, path: `/${rest.join("/")}`, top: rest.length === 0 };
  }
  /** A path below the top of a folder. The top itself and what is above it cannot be changed. */
  function inside(path: string) {
    const found = find(path);
    if (!found || found.top) throw failure("EPERM", "Only a job's own files can change");
    return found;
  }
  function pair(from: string, to: string) {
    const [source, target] = [inside(from), inside(to)];
    if (source.fs !== target.fs) throw failure("EXDEV", "The names are in different folders");
    return { fs: source.fs, from: source.path, to: target.path };
  }
  function supported<T>(method: T | undefined): T {
    if (!method) throw failure("EROFS", "This folder does not support the change");
    return method;
  }
  const getattr = async (path: string) => {
    const found = find(path);
    return found ? found.fs.getattr(found.path) : directory;
  };

  const fs: Folder = {
    getattr,
    async readdir(path) {
      const found = find(path);
      return found ? found.fs.readdir(found.path) : [];
    },
    async open(path, flags) {
      const found = inside(path);
      return found.fs.open(found.path, flags);
    },
    async walk(path, names) {
      const found = find(path);
      if (found?.fs.walk) return found.fs.walk(found.path, names);
      const attributes: FsAttr[] = [];
      let at = path === "/" ? "" : path;
      for (const name of names) {
        at += `/${name}`;
        try { attributes.push(await getattr(at)); }
        catch (error) {
          if (!attributes.length) throw error;
          break;
        }
        if (attributes.at(-1)!.type !== "dir") break;
      }
      return attributes;
    },
    async openAttr(path, flags) {
      const found = inside(path);
      if (found.fs.openAttr) return found.fs.openAttr(found.path, flags);
      const file = await found.fs.open(found.path, flags);
      // Opening can have emptied the file.
      return { file, attr: await found.fs.getattr(found.path) };
    },
    async create(path, mode, options) { const at = inside(path); return supported(at.fs.create).call(at.fs, at.path, mode, options); },
    async mkdir(path, mode, owner) { const at = inside(path); return supported(at.fs.mkdir).call(at.fs, at.path, mode, owner); },
    async symlink(path, target, owner) { const at = inside(path); return supported(at.fs.symlink).call(at.fs, at.path, target, owner); },
    async readlink(path) { const at = inside(path); return supported(at.fs.readlink).call(at.fs, at.path); },
    async remove(path, dir) { const at = inside(path); return supported(at.fs.remove).call(at.fs, at.path, dir); },
    async setattr(path, attr) { const at = inside(path); return supported(at.fs.setattr).call(at.fs, at.path, attr); },
    async rename(from, to) { const at = pair(from, to); return supported(at.fs.rename).call(at.fs, at.from, at.to); },
    async link(target, path) { const at = pair(target, path); return supported(at.fs.link).call(at.fs, at.from, at.to); },
  };
  return {
    fs,
    /** Show a job's folders. The caller owns them and closes them after `hide`. */
    show(job: string, folders: readonly Folder[]) {
      if (!/^[\w-]+$/.test(job) || jobs.has(job)) throw new Error(`Invalid or repeated job ${job}`);
      jobs.set(job, folders);
    },
    hide(job: string) { jobs.delete(job); },
  };
}
