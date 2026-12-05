const maxTransfer = 128 * 1024;

function filesystemError(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

function encodeBytes(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let text = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(text);
}

function decodeBytes(text) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(text);
  return Uint8Array.from(atob(text), byte => byte.charCodeAt(0));
}

function restoreInode(entry) {
  if (typeof entry.ino === "string") entry.ino = BigInt(entry.ino);
  if (typeof entry.dev === "string") entry.dev = BigInt(entry.dev);
  return entry;
}

/** An Unkernel Fs backed by a Fabric filesystem provider. */
export function openFilesystem(origin, { token, fetch: fetcher = globalThis.fetch } = {}) {
  if (typeof token !== "string" || !token) throw new TypeError("openFilesystem() needs the provider's bearer token");
  const base = new URL(origin);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) {
    throw new TypeError("Use an HTTP(S) filesystem provider URL");
  }
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const url = new URL("v1/filesystem", base);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const handles = new Set();
  const opening = new Set();
  let closed = false;

  async function request(op, args) {
    const signal = AbortSignal.timeout(30_000);
    let response;
    try {
      response = await fetcher(url, {
        method: "POST", headers, credentials: "omit", redirect: "error", signal,
        body: JSON.stringify({ op, args }),
      });
    } catch (cause) {
      throw filesystemError(signal.aborted ? "ETIMEDOUT" : "ENOTCONN", `Filesystem provider ${url.origin} is unreachable`, cause);
    }
    const body = await response.json().catch(() => undefined);
    if (!response.ok) {
      throw filesystemError(body?.error?.code ?? (response.status === 401 ? "EACCES" : "EIO"),
        body?.error?.message ?? `Filesystem provider answered ${response.status}`);
    }
    if (!body || typeof body !== "object") {
      throw filesystemError(signal.aborted ? "ETIMEDOUT" : "EPROTO", "Invalid filesystem provider response");
    }
    return body.result;
  }

  async function call(op, ...args) {
    if (closed) throw filesystemError("EBADF", "Filesystem is closed");
    return request(op, args);
  }

  async function openFile(op, ...args) {
    const pending = call(op, ...args).then(({ handle, writable }) => {
      let closing;
      let released = false;
      const fileCall = async (method, ...fileArgs) => {
        if (released) throw filesystemError("EBADF", "File is closed");
        return call(method, handle, ...fileArgs);
      };
      const close = () => {
        released = true;
        return closing ??= request("closeFile", [handle]).then(() => {
          handles.delete(close);
        }, error => {
          closing = undefined;
          throw error;
        });
      };
      handles.add(close);
      return {
        read: async (offset, length) => decodeBytes(await fileCall("read", offset, Math.min(length, maxTransfer))),
        ...(writable && { write: (offset, bytes) => fileCall("write", offset, encodeBytes(bytes.subarray(0, maxTransfer))) }),
        getattr: async () => restoreInode(await fileCall("fileGetattr")),
        setattr: attr => fileCall("fileSetattr", attr),
        fsync: () => fileCall("fsync"),
        close,
      };
    });
    opening.add(pending);
    try {
      const file = await pending;
      if (closed) throw filesystemError("EBADF", "Filesystem is closed");
      return file;
    } finally {
      opening.delete(pending);
    }
  }

  return {
    getattr: async path => restoreInode(await call("getattr", path)),
    readdir: async path => (await call("readdir", path)).map(restoreInode),
    open: (path, flags) => openFile("open", path, flags),
    create: (path, mode) => openFile("create", path, mode),
    mkdir: (path, mode) => call("mkdir", path, mode),
    symlink: (path, target) => call("symlink", path, target),
    readlink: path => call("readlink", path),
    remove: (path, dir) => call("remove", path, dir),
    rename: (from, to) => call("rename", from, to),
    link: (target, path) => call("link", target, path),
    setattr: (path, attr) => call("setattr", path, attr),
    statfs: () => call("statfs"),
    async close() {
      closed = true;
      await Promise.allSettled(opening);
      const results = await Promise.allSettled(Array.from(handles, closeFile => closeFile()));
      const failed = results.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
    },
  };
}
