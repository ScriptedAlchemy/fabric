// Modeled combined behavior of Proofs.check in packages/bench/src/derive.ts (lines 61-85).
// This fixes the provider/backend key to p/wasm and work to w so the image loop and
// work-digest map can be checked together, including their precedence and the case
// where an earlier job in the same phase inserts an image before a later conflict.
// Cross-key image separation is covered by proofs-images.tla.ts, and work-only
// behavior is covered by proofs-digest.tla.ts.
type ImageSha = "c" | "d";
type WorkSha = "a" | "b";

interface ImageEntry {
  provider: "p";
  backend: "wasm";
  sha: ImageSha;
  label: "l";
}

interface WorkEntry {
  work: "w";
  sha: WorkSha;
  label: "l";
}

interface Last {
  img1: "" | ImageSha;
  img2: "" | ImageSha;
  sha: "" | WorkSha;
  err: "" | "boom";
  code: "ok" | "imageConflict" | "workConflict" | "error" | "noShaNone";
}

let images: ImageEntry[] = [];
let works: WorkEntry[] = [];
let last: Last = { img1: "", img2: "", sha: "", err: "", code: "noShaNone" };

function imageSha(): "" | ImageSha {
  for (const entry of images) if (entry.provider === "p" && entry.backend === "wasm") return entry.sha;
  return "";
}

function workSha(): "" | WorkSha {
  for (const entry of works) if (entry.work === "w") return entry.sha;
  return "";
}

function applyImage(image: "" | ImageSha): boolean {
  if (image === "") return false;
  const old = imageSha();
  if (old !== "" && old !== image) return true;
  if (old === "") {
    const next: ImageEntry[] = [];
    for (const entry of images) next.push(entry);
    next.push({ provider: "p", backend: "wasm", sha: image, label: "l" });
    images = next;
  }
  return false;
}

function applyWork(sha: WorkSha): boolean {
  const old = workSha();
  if (old !== "" && old !== sha) return true;
  if (old === "") {
    const next: WorkEntry[] = [];
    for (const entry of works) next.push(entry);
    next.push({ work: "w", sha, label: "l" });
    works = next;
  }
  return false;
}

export const check = (img1: "" | ImageSha, img2: "" | ImageSha, sha: "" | WorkSha, err: "" | "boom") => {
  if (applyImage(img1)) {
    last = { img1, img2, sha, err, code: "imageConflict" };
    return;
  }
  if (applyImage(img2)) {
    last = { img1, img2, sha, err, code: "imageConflict" };
    return;
  }
  if (sha === "") {
    last = { img1, img2, sha, err, code: err === "boom" ? "error" : "noShaNone" };
    return;
  }
  if (applyWork(sha)) {
    last = { img1, img2, sha, err, code: "workConflict" };
    return;
  }
  last = { img1, img2, sha, err, code: "ok" };
};

function findImage(entries: ImageEntry[]): "" | ImageSha {
  for (const entry of entries) if (entry.provider === "p" && entry.backend === "wasm") return entry.sha;
  return "";
}

function findWork(entries: WorkEntry[]): "" | WorkSha {
  for (const entry of entries) if (entry.work === "w") return entry.sha;
  return "";
}

interface Expected {
  code: Last["code"];
  images: ImageEntry[];
  works: WorkEntry[];
}

function expectedAfter(before: { images: ImageEntry[]; works: WorkEntry[] }): Expected {
  const expectedImages: ImageEntry[] = [];
  for (const entry of before.images) expectedImages.push(entry);
  const expectedWorks: WorkEntry[] = [];
  for (const entry of before.works) expectedWorks.push(entry);
  const jobs = [last.img1, last.img2];
  for (const image of jobs) {
    if (image === "") continue;
    const old = findImage(expectedImages);
    if (old !== "" && old !== image) {
      return { code: "imageConflict", images: expectedImages, works: expectedWorks };
    }
    if (old === "") expectedImages.push({ provider: "p", backend: "wasm", sha: image, label: "l" });
  }
  if (last.sha === "") {
    return { code: last.err === "boom" ? "error" : "noShaNone", images: expectedImages, works: expectedWorks };
  }
  const oldWork = findWork(expectedWorks);
  if (oldWork !== "" && oldWork !== last.sha) {
    return { code: "workConflict", images: expectedImages, works: expectedWorks };
  }
  if (oldWork === "") expectedWorks.push({ work: "w", sha: last.sha, label: "l" });
  return { code: "ok", images: expectedImages, works: expectedWorks };
}

function sameImages(a: ImageEntry[], b: ImageEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined || y === undefined || x.provider !== y.provider || x.backend !== y.backend ||
        x.sha !== y.sha || x.label !== y.label) return false;
  }
  return true;
}

function sameWorks(a: WorkEntry[], b: WorkEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined || y === undefined || x.work !== y.work || x.sha !== y.sha || x.label !== y.label) return false;
  }
  return true;
}

/** @always */
export const combinedBehavior = (before: { images: ImageEntry[]; works: WorkEntry[] }) => {
  const expected = expectedAfter(before);
  return last.code === expected.code && sameImages(images, expected.images) && sameWorks(works, expected.works);
};

/** @always */
export const imageConflictLeavesWork = (before: { images: ImageEntry[]; works: WorkEntry[] }) =>
  last.code !== "imageConflict" || sameWorks(works, before.works);

export const wellFormed = () => {
  let imageOk = images.length <= 1;
  let workOk = works.length <= 1;
  for (const entry of images) if (entry.sha !== "c" && entry.sha !== "d") imageOk = false;
  for (const entry of works) if (entry.sha !== "a" && entry.sha !== "b") workOk = false;
  return imageOk && workOk;
};
