/* Impulse BFF storage bridge.
   Implements the window.storage contract that App.jsx's storageService prefers:
     get(key)              -> { value: "<serialized-json>" } | null (missing)
     set(key, serialized)  -> true only when durably persisted by the server
     delete(key)           -> true

   The server is the ONLY store. App.jsx's storageService falls back to localStorage when
   window.storage throws; in a multi-organisation app that would silently keep one organisation's
   data in the browser and show it to the next one signed in. So the app's localStorage keys are
   blocked below: a failed server call surfaces as a visible load/save error instead.

   A 401 means the session ended; the auth gate listens for "impulse:unauthorized" and shows login.

   STALE-WRITE PROTECTION. App.jsx saves whole collections, so two people (or two tabs) editing
   the same collection would otherwise overwrite each other without warning. The bridge remembers
   the version of every key it read or wrote and sends it with each write; the server refuses the
   write (409) if the key has changed since. From that moment this tab is working from out-of-date
   data, so it stops saving ANYTHING — a later save of another collection could otherwise persist
   half of a change — and raises "impulse:conflict" so the auth gate can ask for a reload.

   Writes are serialized PER KEY. App.jsx fires saveKey() without awaiting, so two quick
   saves of "logs" would otherwise race as independent HTTP requests and could land out of
   order — an older array silently overwriting a newer one. Chaining per key guarantees the
   server applies writes in the order the UI issued them, each carrying the version the previous
   one produced. Reads of a key wait for that key's pending writes so a read-after-write never
   sees stale data. */

const BFF_BASE_URL = (import.meta.env?.VITE_BFF_URL || "").replace(/\/$/, "");
const keyUrl = (key) => `${BFF_BASE_URL}/api/storage/${encodeURIComponent(key)}`;
const credentials = BFF_BASE_URL ? "include" : "same-origin";

const APP_STORAGE_NAMESPACE = "impulse:v4:"; // App.jsx STORAGE_NAMESPACE
for (const method of ["getItem", "setItem"]) {
  const original = Storage.prototype[method];
  Storage.prototype[method] = function (key, ...rest) {
    if (String(key).startsWith(APP_STORAGE_NAMESPACE)) throw new Error("Browser storage is disabled: data lives on the server.");
    return original.call(this, key, ...rest);
  };
}

const versions = new Map(); // key -> version last seen from the server (0 = key is missing)
let stale = false;

function markStale(key) {
  if (!stale) {
    stale = true;
    window.dispatchEvent(new CustomEvent("impulse:conflict", { detail: { key } }));
  }
}
function assertFresh() {
  if (stale) throw new Error("This tab is out of date. Reload to continue saving.");
}
function fail(res, verb, key) {
  if (res.status === 401) window.dispatchEvent(new Event("impulse:unauthorized"));
  if (res.status === 409) markStale(key);
  throw new Error(`BFF ${verb} failed: ${res.status}`);
}

const pendingByKey = new Map();
function enqueue(key, task) {
  const prev = pendingByKey.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(task);
  pendingByKey.set(key, next);
  next.finally(() => { if (pendingByKey.get(key) === next) pendingByKey.delete(key); }).catch(() => {});
  return next;
}
function afterPending(key) {
  return (pendingByKey.get(key) || Promise.resolve()).catch(() => {});
}

window.storage = {
  async get(key) {
    await afterPending(key);
    const res = await fetch(keyUrl(key), { cache: "no-store", credentials });
    if (res.status === 404) { versions.set(key, 0); return null; }
    if (!res.ok) fail(res, "GET", key);
    const data = await res.json();
    versions.set(key, data.version);
    return data;
  },
  set(key, serializedValue) {
    return enqueue(key, async () => {
      assertFresh();
      const res = await fetch(keyUrl(key), {
        method: "PUT",
        credentials,
        headers: { "Content-Type": "application/json" },
        // A key this tab never read has no known version; the server then applies the write as-is.
        body: JSON.stringify({ value: serializedValue, baseVersion: versions.get(key) }),
      });
      if (!res.ok) fail(res, "PUT", key);
      const data = await res.json();
      if (data.ok === true && data.durable === true) { versions.set(key, data.version); return true; }
      return false;
    });
  },
  delete(key) {
    return enqueue(key, async () => {
      assertFresh();
      const base = versions.get(key);
      const res = await fetch(keyUrl(key) + (base === undefined ? "" : `?baseVersion=${base}`), { method: "DELETE", credentials });
      if (!res.ok) fail(res, "DELETE", key);
      versions.set(key, 0);
      return true;
    });
  },
};
