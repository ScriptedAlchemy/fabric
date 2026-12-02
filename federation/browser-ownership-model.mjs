import { createOwnershipModel } from "./ownership-model.mjs";

const database = "unkernel-fabric-ownership";
const storeName = "models";

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(database, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
  });
}

function storedWeights(db, name, weights) {
  return new Promise((resolve, reject) => {
    const writing = weights !== undefined;
    const transaction = db.transaction(storeName, writing ? "readwrite" : "readonly");
    const store = transaction.objectStore(storeName);
    const request = writing ? store.put(weights, name) : store.get(name);
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error ?? request.error ?? new Error("Model transaction aborted"));
  });
}

export async function openBrowserOwnershipModel(name, { device, weights, signal } = {}) {
  if (typeof name !== "string" || !name.trim()) throw new TypeError("Expected a non-empty model name");
  if (!globalThis.indexedDB || !globalThis.navigator?.locks)
    throw new Error("Browser model persistence requires IndexedDB and Web Locks on a secure origin");

  const ready = Promise.withResolvers();
  const release = Promise.withResolvers();
  const lock = navigator.locks.request(database + "/" + name, { signal }, async () => {
    const db = await openDatabase();
    let model, closing = false, pending = Promise.resolve();
    async function load() {
      const stored = await storedWeights(db, name);
      if (stored !== undefined && !(stored instanceof Float32Array)) throw new TypeError("Invalid stored ownership weights");
      const loaded = await createOwnershipModel({ device, weights: stored ?? weights });
      try {
        if (stored === undefined) await storedWeights(db, name, await loaded.exportWeights());
      } catch (error) {
        await loaded.dispose();
        throw error;
      }
      model = loaded;
      return loaded;
    }
    function run(operation) {
      if (closing) return Promise.reject(new Error("Ownership model is disposed"));
      const result = pending.then(async () => operation(model ?? await load()));
      pending = result.catch(() => {});
      return result;
    }
    try {
      const initialBackend = (await load()).backend;
      ready.resolve({
        get backend() { return model?.backend ?? initialBackend; },
        predict(examples) { return run(current => current.predict(examples)); },
        exportWeights() { return run(current => current.exportWeights()); },
        train(examples) {
          return run(async current => {
            try {
              const predictions = await current.train(examples);
              if (predictions.length) await storedWeights(db, name, await current.exportWeights());
              return predictions;
            } catch (error) {
              // An aborted commit can leave device weights ahead of the durable record.
              model = undefined;
              await current.dispose();
              throw error;
            }
          });
        },
        dispose() { closing = true; release.resolve(); return lock; },
      });
      await release.promise;
      await pending;
    } finally {
      try { await model?.dispose(); } finally { db.close(); }
    }
  });
  lock.catch(ready.reject);
  return ready.promise;
}
