// Dependency order: each package depends only on packages before it.
export const published = ["contract", "guest", "peer", "client", "application", "provider", "bench", "cli"];

export const nativePlatforms = {
  "darwin-arm64": { os: "darwin", cpu: "arm64", helpers: ["unkernel-vz"], images: ["arm64"] },
  "darwin-x64": { os: "darwin", cpu: "x64", helpers: [], images: [] },
  "linux-arm64": { os: "linux", cpu: "arm64", helpers: ["fabric-rdma", "fabric-peer-link"], images: ["arm64", "arm64-64k"] },
  "linux-x64": { os: "linux", cpu: "x64", helpers: [], images: ["x86_64"] },
};
export const nativePackageName = (key: string) => `@fabric/native-${key}`;
export const platformPackages = Object.keys(nativePlatforms).map(key => `native-${key}`);
export const releasePackages = [...published, ...platformPackages];
export const publishedNames = releasePackages.map(name => `@fabric/${name}`);
