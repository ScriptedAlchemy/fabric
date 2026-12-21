// Modeled (not imported) model of Proofs.check in packages/bench/src/derive.ts (lines 61-85),
// isolated to the per-(provider,backend) image digest map. Phases have no work digest
// (phase.sha256 is empty) and jobs have no error, so only the image loop and its return are exercised.
// Labels are fixed to "l" because they only appear in diagnostic text.
type Id = "p" | "q";
type Backend = "wasm" | "nvm";
type ImageSha = "c" | "d";

interface ImageEntry {
  provider: Id;
  backend: Backend;
  sha: ImageSha;
  label: "l";
}

interface Last {
  kind: "one" | "two";
  provider: Id;
  backend: Backend;
  img1: "" | ImageSha;
  img2: "" | ImageSha;
  code: "ok" | "conflict";
}

let images: ImageEntry[] = [];
let last: Last = { kind: "one", provider: "p", backend: "wasm", img1: "", img2: "", code: "ok" };

function imageSha(entries: ImageEntry[], provider: Id, backend: Backend): "" | ImageSha {
  for (const entry of entries) {
    if (entry.provider === provider && entry.backend === backend) return entry.sha;
  }
  return "";
}

function applyImage(provider: Id, backend: Backend, image: "" | ImageSha): boolean {
  if (image === "") return false;
  const old = imageSha(images, provider, backend);
  if (old !== "" && old !== image) return true;
  if (old === "") {
    const next: ImageEntry[] = [];
    for (const entry of images) next.push(entry);
    next.push({ provider, backend, sha: image, label: "l" });
    images = next;
  }
  return false;
}

export const checkOne = (provider: Id, backend: Backend, image: "" | ImageSha) => {
  const conflict = applyImage(provider, backend, image);
  last = { kind: "one", provider, backend, img1: image, img2: "", code: conflict ? "conflict" : "ok" };
};

export const checkTwo = (image1: "" | ImageSha, image2: "" | ImageSha) => {
  let conflict = false;
  if (!conflict) conflict = applyImage("p", "wasm", image1);
  if (!conflict) conflict = applyImage("p", "wasm", image2);
  last = { kind: "two", provider: "p", backend: "wasm", img1: image1, img2: image2,
    code: conflict ? "conflict" : "ok" };
};

interface JobSpec {
  provider: Id;
  backend: Backend;
  image: "" | ImageSha;
}

function requestJobs(): JobSpec[] {
  const jobs: JobSpec[] = [];
  if (last.kind === "one") {
    jobs.push({ provider: last.provider, backend: last.backend, image: last.img1 });
  } else {
    jobs.push({ provider: "p", backend: "wasm", image: last.img1 });
    jobs.push({ provider: "p", backend: "wasm", image: last.img2 });
  }
  return jobs;
}

interface Expected {
  conflict: boolean;
  entries: ImageEntry[];
}

function expectedAfter(before: ImageEntry[]): Expected {
  const entries: ImageEntry[] = [];
  for (const entry of before) entries.push(entry);
  let conflict = false;
  for (const job of requestJobs()) {
    if (conflict || job.image === "") continue;
    const old = imageSha(entries, job.provider, job.backend);
    if (old !== "" && old !== job.image) {
      conflict = true;
    } else if (old === "") {
      entries.push({ provider: job.provider, backend: job.backend, sha: job.image, label: "l" });
    }
  }
  return { conflict, entries };
}

function sameMap(a: ImageEntry[], b: ImageEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (const x of a) {
    const sha = imageSha(b, x.provider, x.backend);
    if (sha === "" || sha !== x.sha || x.label !== "l") return false;
    for (const y of b) {
      if (y.provider === x.provider && y.backend === x.backend && y.sha !== x.sha) return false;
    }
  }
  for (const y of b) {
    const sha = imageSha(a, y.provider, y.backend);
    if (sha === "" || sha !== y.sha) return false;
  }
  return true;
}

/** @always */
export const conflictRejected = (before: { images: ImageEntry[] }) => {
  const expected = expectedAfter(before.images);
  const expectedCode = expected.conflict ? "conflict" : "ok";
  return last.code === expectedCode && sameMap(images, expected.entries);
};

export const wellFormed = () => {
  let ok = true;
  for (let i = 0; i < images.length; i++) {
    const a = images[i];
    if (a === undefined) ok = false;
    else if (a.sha !== "c" && a.sha !== "d") ok = false;
    for (let j = i + 1; j < images.length; j++) {
      const b = images[j];
      if (a !== undefined && b !== undefined &&
        a.provider === b.provider && a.backend === b.backend) ok = false;
    }
  }
  return ok && images.length <= 4;
};
