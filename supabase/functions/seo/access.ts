// Everything that touches a login or key lives here; index.ts holds the logic.
const SB = Deno.env.get("SUPABASE_URL");
const SK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const DFS = Deno.env.get("DATAFORSEO_BASE") || "https://api.dataforseo.com";

export async function db(method, path, body, prefer) {
  const res = await fetch(`${SB}/rest/v1/${path}`, {
    method,
    headers: { apikey: SK, authorization: `Bearer ${SK}`, "content-type": "application/json", prefer: prefer || "return=representation" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`database ${method} ${path.split("?")[0]} failed (${res.status}): ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

export async function dfs(method, path, body) {
  const login = Deno.env.get("DATAFORSEO_LOGIN");
  const password = Deno.env.get("DATAFORSEO_PASSWORD");
  if (!login || !password) throw new Error("DataForSEO login is not set yet");
  const res = await fetch(`${DFS}${path}`, {
    method,
    headers: { authorization: "Basic " + btoa(`${login}:${password}`), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* handled below */ }
  if (!data) throw new Error(`DataForSEO answered with status ${res.status}`);
  if (res.status === 401 || data.status_code === 40100) throw new Error("DataForSEO rejected the login");
  return data;
}

export const allowed = (req, cfg) => Boolean(cfg.seo_key) && req.headers.get("x-seo-key") === cfg.seo_key;
