import "../../../test/private-home.mjs";
import assert from "node:assert/strict";
import { constants } from "node:os";
import test from "node:test";
import { launcherVerdict, startMark } from "../src/standing-guest.ts";

const line = "fabric-job: started 0123";
const text = (bytes: Uint8Array | undefined) => bytes === undefined ? "" : Buffer.from(bytes).toString();

test("a job's standard error passes as it comes, without the launcher's marks", () => {
  const mark = startMark(line);
  assert.equal(text(mark.filter(Buffer.from("launcher talk\n"))), "");
  assert.equal(text(mark.filter(Buffer.from(`${line}\nwaiting\n`))), "launcher talk\nwaiting\n");
  // Only a tail that could begin the second mark waits for more.
  assert.equal(text(mark.filter(Buffer.from("progress 1\n"))), "progress 1\n");
  assert.equal(text(mark.filter(Buffer.from("half a line fabric-job: sta"))), "half a line ");
  assert.equal(text(mark.filter(Buffer.from("ying\n"))), "fabric-job: staying\n");
  assert.equal(text(mark.filter(Buffer.from(`last\n${line}\n`))), "last\n");
  assert.deepEqual(mark.finish(), { ended: true, rest: undefined, said: `launcher talk\nwaiting\nprogress 1\nhalf a line fabric-job: staying\nlast\n${line}` });
});

test("a status is the job's only when the launcher says so", () => {
  const ended = (chunks: string[]) => {
    const mark = startMark(line);
    for (const chunk of chunks) mark.filter(Buffer.from(chunk));
    const { ended, said } = mark.finish();
    return { unstarted: mark.unstarted(), ended, tail: said };
  };
  const ran = ended([`${line}\n`, "output\n", `${line}\n`]);
  assert.equal(launcherVerdict(ran, { signal: null }, 64), undefined);
  // The launcher exited after the start without saying how the command ended, as when it cannot make a thread.
  const cut = ended([`${line}\n`, "fatal error: newosproc\n"]);
  assert.match(launcherVerdict(cut, { signal: null }, 64) ?? "", /ended before it could say how the command ended\. fatal error: newosproc/);
  // The launcher outlives a job the kernel ends for want of memory, so a launcher that was ended gives no outcome.
  assert.match(launcherVerdict(cut, { signal: constants.signals.SIGKILL }, 64) ?? "", /It was ended by SIGKILL\./);
  // Past the job's own limit the launcher says so with its mark and ends itself as the job ended.
  assert.equal(launcherVerdict(ran, { signal: constants.signals.SIGKILL }, 64), undefined);
  const guest = ended([`${line}\n`, "fabric-job: the guest ran out of memory, and its kernel ended the job within its own 64 MiB\n"]);
  assert.match(launcherVerdict(guest, { signal: null }, 64) ?? "", /the guest ran out of memory/);
  const never = ended(["fabric-job: no space left on device\n"]);
  assert.match(launcherVerdict(never, { signal: null }, 64) ?? "", /did not run\. fabric-job: no space left/);
  assert.match(launcherVerdict(ended([]), { signal: constants.signals.SIGKILL }, 2) ?? "", /did not run\. The launcher was ended by SIGKILL, most likely past the job's 2 MiB/);
});
