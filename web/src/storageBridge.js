/* Impulse BFF storage bridge.
   Implements the window.storage contract that App.jsx's storageService prefers:
     get(key)              -> { value: "<serialized-json>" } | null (missing)
     set(key, serialized)  -> true only when durably persisted in SQLite
     delete(key)           -> true
   Any thrown error makes storageService fall back to localStorage, exactly as before.

   Writes are serialized PER KEY. App.jsx fires saveKey() without awaiting, so two quick
   saves of "logs" would otherwise race as independent HTTP requests and could land out of
   order — an older array silently overwriting a newer one. Chaining per key guarantees the
   server applies writes in the order the UI issued them. Reads of a key wait for that key's
   pending writes so a read-after-write never sees stale data. */

const BFF_BASE_URL = (import.meta.env?.VITE_BFF_URL || "").replace(/\/$/, "");
const keyUrl = (key) => `${BFF_BASE_URL}/api/storage/${encodeURIComponent(key)}`;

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
    if (!res.ok) throw new Error(`BFF GET failed: ${res.status}`);
    return await res.json();
  },
  set(key, serializedValue) {
    return enqueue(key, async () => {
      const res = await fetch(keyUrl(key), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: serializedValue }),
      });
      if (!res.ok) throw new Error(`BFF PUT failed: ${res.status}`);
      const data = await res.json();
      return data.ok === true && data.durable === true;
    });
  },
  delete(key) {
    return enqueue(key, async () => {
      const res = await fetch(keyUrl(key), { method: "DELETE" });
      if (!res.ok) throw new Error(`BFF DELETE failed: ${res.status}`);
      return true;
    });
  },
};
