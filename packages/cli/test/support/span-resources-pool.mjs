export const fixture = {};

export async function enrolledPool() {
  return fixture.pool;
}

export async function listFileExports() { return []; }
export async function requestFileGrant(_target, _key, request) { return request; }
export async function stageGuestRoot(target, ...args) { return fixture.stage(target.id, ...args); }
export async function stageGuestImage(target, ...args) { return fixture.stage(target.id, ...args); }
