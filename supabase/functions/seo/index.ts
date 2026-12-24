// Monthly keyword rankings and ChatGPT prompt checks through DataForSEO.
// Plain fetch only, so the same file runs in Supabase Edge Functions and in local tests.
//
// Secrets (set in Supabase, never in code): DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD
// Every request must carry the x-seo-key header.
//
//   POST ?action=seed     body { baseline_month, baseline_checked, keywords:[...], prompts:[...] }
//   POST ?action=start    queue this month's checks (safe to repeat; only queues what is missing)
//   POST ?action=collect  fetch finished checks
//   GET  (no action)      the report the dashboard reads

const SB = Deno.env.get("SUPABASE_URL");
const SK = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
const DFS = Deno.env.get("DATAFORSEO_BASE") || "https://api.dataforseo.com";
const DEPTH = 30;
const MARKETS = {
  uae_en: { location_code: 2784, language_code: "en" },
  uae_ar: { location_code: 2784, language_code: "ar" },
  ksa_en: { location_code: 2682, language_code: "en" },
  ksa_ar: { location_code: 2682, language_code: "ar" },
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

async function db(method, path, body, prefer) {
  const res = await fetch(`${SB}/rest/v1/${path}`, {
    method,
    headers: { apikey: SK, authorization: `Bearer ${SK}`, "content-type": "application/json", prefer: prefer || "return=representation" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`database ${method} ${path.split("?")[0]} failed (${res.status}): ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

function dfsAuth() {
  const login = Deno.env.get("DATAFORSEO_LOGIN");
  const password = Deno.env.get("DATAFORSEO_PASSWORD");
  if (!login || !password) throw new Error("DataForSEO login is not set yet");
  return "Basic " + btoa(`${login}:${password}`);
}
async function dfs(method, path, body) {
  const res = await fetch(`${DFS}${path}`, {
    method,
    headers: { authorization: dfsAuth(), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* handled below */ }
  if (!data) throw new Error(`DataForSEO answered with status ${res.status}`);
  if (res.status === 401 || data.status_code === 40100) throw new Error("DataForSEO rejected the login");
  return data;
}

const chunk = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
async function pool(items, size, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) { const item = items[next++]; await fn(item); }
  }));
}
// First day of the current month in Dubai time
function thisMonth() {
  const d = new Date(Date.now() + 4 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
}
async function settings() {
  const rows = await db("GET", "seo_settings?select=key,value");
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

// ---------- seed ----------

async function seed(body) {
  const keywords = (body.keywords || []).filter((k) => MARKETS[k.market] && String(k.keyword || "").trim());
  const prompts = (body.prompts || []).filter((p) => MARKETS[p.market] && String(p.prompt || "").trim());
  const out = { keywords: 0, baseline: 0, prompts: 0 };
  if (keywords.length) {
    await db("PATCH", "seo_keywords?active=eq.true", { active: false }, "return=minimal");
    const saved = [];
    for (const part of chunk(keywords, 200)) {
      const rows = part.map((k) => ({ market: k.market, keyword: String(k.keyword).trim(), target_url: k.url || null, search_volume: Number.isFinite(k.volume) ? k.volume : null, active: true }));
      saved.push(...await db("POST", "seo_keywords?on_conflict=market,keyword", rows, "resolution=merge-duplicates,return=representation"));
    }
    out.keywords = saved.length;
    if (/^\d{4}-\d{2}-01$/.test(body.baseline_month || "")) {
      const ids = new Map(saved.map((r) => [`${r.market}|${r.keyword}`, r.id]));
      const base = keywords.filter((k) => Number.isInteger(k.baseline) && ids.has(`${k.market}|${String(k.keyword).trim()}`)).map((k) => ({
        keyword_id: ids.get(`${k.market}|${String(k.keyword).trim()}`), month: body.baseline_month, status: "baseline",
        position: k.baseline, url: k.url || null, checked_at: body.baseline_checked || body.baseline_month, note: "From the SEO sheet",
      }));
      for (const part of chunk(base, 200)) await db("POST", "seo_ranks?on_conflict=keyword_id,month", part, "resolution=ignore-duplicates,return=minimal");
      out.baseline = base.length;
    }
  }
  if (prompts.length) {
    await db("PATCH", "seo_prompts?active=eq.true", { active: false }, "return=minimal");
    const rows = prompts.map((p) => ({ market: p.market, prompt: String(p.prompt).trim(), active: true }));
    out.prompts = (await db("POST", "seo_prompts?on_conflict=market,prompt", rows, "resolution=merge-duplicates,return=representation")).length;
  }
  return out;
}

// ---------- start ----------

async function queue(kind, month) {
  const cfg = kind === "ranks"
    ? { items: "seo_keywords?active=eq.true&select=id,market,text:keyword&limit=1000", done: `seo_ranks?month=eq.${month}&select=ref:keyword_id&limit=1000`, table: "seo_ranks", ref: "keyword_id", conflict: "keyword_id,month", path: "/v3/serp/google/organic/task_post", extra: { depth: DEPTH, device: "desktop" } }
    : { items: "seo_prompts?active=eq.true&select=id,market,text:prompt&limit=1000", done: `seo_prompt_results?month=eq.${month}&select=ref:prompt_id&limit=1000`, table: "seo_prompt_results", ref: "prompt_id", conflict: "prompt_id,month", path: "/v3/ai_optimization/chat_gpt/llm_scraper/task_post", extra: { force_web_search: true } };
  const [items, done] = await Promise.all([db("GET", cfg.items), db("GET", cfg.done)]);
  const have = new Set(done.map((r) => r.ref));
  const todo = items.filter((i) => !have.has(i.id));
  let queued = 0, refused = 0, cost = 0;
  for (const part of chunk(todo, 100)) {
    const res = await dfs("POST", cfg.path, part.map((i) => ({ keyword: i.text, ...MARKETS[i.market], ...cfg.extra, tag: String(i.id) })));
    if (res.status_code !== 20000) throw new Error(`DataForSEO refused the batch: ${String(res.status_message).slice(0, 150)}`);
    cost += Number(res.cost) || 0;
    const rows = [];
    for (const t of res.tasks || []) {
      const id = Number(t.data && t.data.tag);
      if (!id) continue;
      if (t.status_code === 20100 && t.id) { rows.push({ [cfg.ref]: id, month, status: "pending", task_id: t.id }); queued++; }
      else { rows.push({ [cfg.ref]: id, month, status: "failed", note: String(t.status_message || "Refused").slice(0, 200), checked_at: new Date().toISOString() }); refused++; }
    }
    if (rows.length) await db("POST", `${cfg.table}?on_conflict=${cfg.conflict}`, rows, "resolution=ignore-duplicates,return=minimal");
  }
  return { queued, refused, already: have.size, cost: Math.round(cost * 10000) / 10000 };
}

// ---------- collect ----------

const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } };
const onDomain = (host, domain) => host === domain || host.endsWith(`.${domain}`);

function readRank(result, domain) {
  for (const item of (result && result.items) || []) {
    if (item.type !== "organic") continue;
    const host = String(item.domain || hostOf(item.url)).toLowerCase();
    if (onDomain(host, domain)) return { position: item.rank_group, url: item.url || null };
  }
  return { position: null, url: null };
}

function readAnswer(result, domain, brandPattern) {
  const brand = new RegExp(brandPattern, "i");
  const texts = [], brands = [], sources = [];
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== "object") return;
    if (typeof node.markdown === "string" && !/^chat_gpt_images/.test(node.type || "")) texts.push(node.markdown);
    if (node.type === "chat_gpt_brand_entity" && node.title && !brands.includes(node.title)) brands.push(node.title);
    if (node.type === "chat_gpt_source" && (node.url || node.domain)) {
      const host = String(node.domain || hostOf(node.url)).toLowerCase().replace(/^www\./, "");
      if (host && !sources.some((s) => s.url === node.url)) sources.push({ domain: host, url: node.url || null, title: node.title || null });
    }
    Object.values(node).forEach((v) => { if (v && typeof v === "object") walk(v); });
  };
  walk((result && result.items) || []);
  const answer = texts.join("\n");
  const cited = sources.some((s) => onDomain(s.domain, domain));
  const mentioned = brand.test(answer) || brands.some((b) => brand.test(b)) || cited;
  const at = brands.findIndex((b) => brand.test(b));
  let excerpt = null;
  const hit = answer.search(brand);
  if (hit >= 0) excerpt = answer.slice(Math.max(0, hit - 120), hit + 240).replace(/\s+/g, " ").trim();
  return { mentioned, cited, position: at >= 0 ? at + 1 : null, brands: brands.slice(0, 25), sources: sources.slice(0, 25), excerpt };
}

async function collectKind(kind, limit, cfg) {
  const table = kind === "ranks" ? "seo_ranks" : "seo_prompt_results";
  const path = kind === "ranks" ? "/v3/serp/google/organic/task_get/regular/" : "/v3/ai_optimization/chat_gpt/llm_scraper/task_get/advanced/";
  const pending = await db("GET", `${table}?status=eq.pending&select=id,task_id,attempts&order=tried_at.asc.nullsfirst,id.asc&limit=${limit}`);
  let done = 0, waiting = 0, failed = 0;
  await pool(pending, 8, async (row) => {
    const now = new Date().toISOString();
    let patch;
    try {
      const res = await dfs("GET", path + encodeURIComponent(row.task_id));
      const task = (res.tasks || [])[0] || {};
      const result = (task.result || [])[0];
      if (task.status_code === 20000 && result) {
        patch = { status: "done", checked_at: now, tried_at: now, ...(kind === "ranks" ? readRank(result, cfg.domain) : readAnswer(result, cfg.domain, cfg.brand_pattern)) };
        done++;
      } else if (task.status_code === 20000 || [40601, 40602, 20100].includes(task.status_code)) {
        // Still being worked on. Give up after two days of trying.
        if (row.attempts >= 300) { patch = { status: "failed", note: "No result after two days", checked_at: now, tried_at: now }; failed++; }
        else { patch = { attempts: row.attempts + 1, tried_at: now }; waiting++; }
      } else {
        patch = { status: "failed", note: String(task.status_message || res.status_message || "No result").slice(0, 200), checked_at: now, tried_at: now };
        failed++;
      }
    } catch (e) {
      if (/login/i.test(e.message)) throw e;
      patch = { attempts: row.attempts + 1, tried_at: now };
      waiting++;
    }
    await db("PATCH", `${table}?id=eq.${row.id}`, patch, "return=minimal");
  });
  return { done, waiting, failed };
}

// ---------- entry ----------

Deno.serve(async (req) => {
  try {
    const url = new URL(req.url);
    const cfg = await settings();
    if (!cfg.seo_key || req.headers.get("x-seo-key") !== cfg.seo_key) return json({ error: "forbidden" }, 403);
    const action = url.searchParams.get("action") || "";
    if (req.method === "GET" && !action) return json(await db("POST", "rpc/seo_report", {}));
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    if (action === "seed") return json(await seed(await req.json()));
    if (action === "start") {
      const month = thisMonth();
      return json({ month, ranks: await queue("ranks", month), prompts: await queue("prompts", month) });
    }
    if (action === "collect") {
      return json({ ranks: await collectKind("ranks", 60, cfg), prompts: await collectKind("prompts", 20, cfg) });
    }
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    console.error(e && e.message);
    return json({ error: String((e && e.message) || "failed").slice(0, 300) }, 500);
  }
});
