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

   Writes are serialized PER KEY. App.jsx fires saveKey() without awaiting, so two quick
   saves of "logs" would otherwise race as independent HTTP requests and could land out of
   order — an older array silently overwriting a newer one. Chaining per key guarantees the
   server applies writes in the order the UI issued them. Reads of a key wait for that key's
   pending writes so a read-after-write never sees stale data. */

const BFF_BASE_URL = (import.meta.env?.VITE_BFF_URL || "").replace(/\/$/, "");
const keyUrl = (key) => `${BFF_BASE_URL}/api/storage/${encodeURIComponent(key)}`;

const APP_STORAGE_NAMESPACE = "impulse:v4:"; // App.jsx STORAGE_NAMESPACE
for (const method of ["getItem", "setItem"]) {
  const original = Storage.prototype[method];
  Storage.prototype[method] = function (key, ...rest) {
    if (String(key).startsWith(APP_STORAGE_NAMESPACE)) throw new Error("Browser storage is disabled: data lives on the server.");
    return original.call(this, key, ...rest);
  };
}

function fail(res, verb) {
  if (res.status === 401) window.dispatchEvent(new Event("impulse:unauthorized"));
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
    const res = await fetch(keyUrl(key), { cache: "no-store" });
    if (res.status === 404) return null;
    if (!res.ok) fail(res, "GET");
    return await res.json();
  },
  set(key, serializedValue) {
    return enqueue(key, async () => {
      const res = await fetch(keyUrl(key), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: serializedValue }),
      });
      if (!res.ok) fail(res, "PUT");
      const data = await res.json();
      return data.ok === true && data.durable === true;
    });
  },
  delete(key) {
    return enqueue(key, async () => {
      const res = await fetch(keyUrl(key), { method: "DELETE" });
      if (!res.ok) fail(res, "DELETE");
      return true;
    });
  },
};
