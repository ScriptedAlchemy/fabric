// Modeled (not imported) model of Proofs.check in packages/bench/src/derive.ts (lines 61-85),
// isolated to the work-digest map. Jobs carry no receipt image so the image map is untouched.
// Phase digest is a nonempty string ("a" or "b"); empty string models an absent digest.
// Labels are fixed to "l" because they only appear in diagnostic text.
type Work = "w" | "x";
type Sha = "a" | "b";

interface Entry {
  work: Work;
  sha: Sha;
  label: "l";
}

interface Last {
  work: Work;
  sha: "" | Sha;
  err: "" | "boom";
  code: "ok" | "conflict" | "noShaError" | "noShaNone";
}

let works: Entry[] = [];
let last: Last = { work: "w", sha: "", err: "", code: "noShaNone" };

export const check = (work: Work, sha: "" | Sha, err: "" | "boom") => {
  if (sha === "") {
    const code = err === "boom" ? "noShaError" : "noShaNone";
    last = { work, sha, err, code };
    return;
  }
  let oldSha: "" | Sha = "";
  for (const entry of works) {
    if (entry.work === work) oldSha = entry.sha;
  }
  if (oldSha !== "" && oldSha !== sha) {
    last = { work, sha, err, code: "conflict" };
    return;
  }
  if (oldSha === "") {
    const next: Entry[] = [];
    for (const entry of works) next.push(entry);
    next.push({ work, sha, label: "l" });
    works = next;
  }
  last = { work, sha, err, code: "ok" };
};

function sameEntries(a: Entry[], b: Entry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined || y === undefined) return false;
    if (x.work !== y.work || x.sha !== y.sha || x.label !== y.label) return false;
  }
  return true;
}

function entrySha(entries: Entry[], work: Work): "" | Sha {
  for (const entry of entries) if (entry.work === work) return entry.sha;
  return "";
}

/** @always */
export const conflictRejected = (before: { works: Entry[] }) => {
  const oldSha = entrySha(before.works, last.work);
  if (last.sha === "") {
    const expected = last.err === "boom" ? "noShaError" : "noShaNone";
    return last.code === expected && sameEntries(works, before.works);
  }
  if (oldSha !== "" && oldSha !== last.sha) {
    return last.code === "conflict" && sameEntries(works, before.works);
  }
  if (last.code !== "ok") return false;
  const newSha = entrySha(works, last.work);
  if (newSha !== last.sha) return false;
  // Every other work keeps its previous digest, and no entries were dropped.
  if (works.length !== before.works.length && works.length !== before.works.length + 1) return false;
  for (const entry of before.works) {
    if (entry.work !== last.work) {
      if (entrySha(works, entry.work) !== entry.sha) return false;
    }
  }
  return true;
};

export const wellFormed = () => {
  let ok = true;
  for (let i = 0; i < works.length; i++) {
    const a = works[i];
    if (a === undefined) ok = false;
    else if (a.sha !== "a" && a.sha !== "b") ok = false;
    for (let j = i + 1; j < works.length; j++) {
      const b = works[j];
      if (a !== undefined && b !== undefined && a.work === b.work) ok = false;
    }
  }
  return ok && works.length <= 2;
};
