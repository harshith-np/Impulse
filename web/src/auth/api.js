const BASE = (import.meta.env?.VITE_BFF_URL || "").replace(/\/$/, "");

// Calls the BFF with the session cookie. Resolves to the JSON body; rejects with an Error whose
// message is the server's own explanation and whose .status is the HTTP status.
export async function api(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    credentials: BASE ? "include" : "same-origin",
    cache: "no-store",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty or non-JSON body */ }
  if (!res.ok) {
    const message = res.status === 429 ? "Too many attempts. Wait a minute and try again." : data?.error || `Request failed (${res.status}).`;
    throw Object.assign(new Error(message), { status: res.status });
  }
  return data;
}
