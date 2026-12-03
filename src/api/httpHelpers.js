/**
 * httpHelpers.js — shared low-level fetch wrappers
 *
 * QL_BASE  / qlFetch   → ql-api.tcgplayer.com  (Roca Vision / Scan API)
 * STORE_BASE / storeFetch → store.tcgplayer.com (Pricing/Inventory API)
 *
 * Both rely on the browser's existing session cookies; credentials:'include'
 * forwards them automatically.
 */

export const QL_BASE        = "https://ql-api.tcgplayer.com";
export const STORE_BASE     = "https://store.tcgplayer.com";
export const MP_SEARCH_BASE = "https://mp-search-api.tcgplayer.com";

/* ── Low-level helpers ───────────────────────────────────────────── */

export async function qlFetch(path, opts = {}) {
  const url = QL_BASE + (path.startsWith("/") ? path : "/" + path);
  const headers = { "Content-Type": "application/json", ...(opts.headers || {}) };
  const r = await fetch(url, { credentials: "include", ...opts, headers });
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error("SessionExpired"), { status: r.status });
  if (r.status === 204 || r.headers.get("content-length") === "0") return {};
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!r.ok) {
    const msg = (typeof body === "object" && (body?.title || body?.message || body?.error))
      || (typeof body === "string" && body)
      || `ql-api ${r.status}`;
    throw Object.assign(new Error(msg), { status: r.status, body });
  }
  return body;
}

export async function storeFetch(path, opts = {}) {
  const url = STORE_BASE + (path.startsWith("/") ? path : "/" + path);
  const headers = {
    "X-Requested-With": "XMLHttpRequest",
    ...(opts.headers || {})
  };
  const r = await fetch(url, { credentials: "include", ...opts, headers });
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error("SessionExpired"), { status: r.status });
  const text = await r.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!r.ok) {
    const msg = (typeof body === "object" && (body?.title || body?.message || body?.error))
      || (typeof body === "string" && body)
      || `store ${r.status}`;
    throw Object.assign(new Error(msg), { status: r.status, body });
  }
  return body;
}
