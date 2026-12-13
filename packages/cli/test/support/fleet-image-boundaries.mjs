// The fleet's enrollment and RoCEv2 helper. The CLI's image resolution, platform choice, archive cache and job
// construction run for real against these providers, so a test can count Docker work without a VM.
export const control = { views: [], jobs: [], schedule: undefined };
export async function enrolledPool() {
  return {
    self: undefined,
    registry: { async refresh() {}, list: () => control.views },
    async schedule(jobs, options) {
      control.jobs.push(...jobs);
      return control.schedule ? control.schedule(jobs, options) : jobs.map((_job, index) => ({ index, refusals: [],
        outcome: { status: "queued", reason: [] } }));
    },
  };
}
export async function detectRdma() { return { reason: "No RoCEv2 helper in this fixture." }; }
export function probeTransports() { return async () => 0; }
export function startRootRdma() { throw new Error("No RoCEv2 helper in this fixture."); }
