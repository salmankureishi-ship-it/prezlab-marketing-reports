// Monthly keyword rankings and ChatGPT prompt checks through DataForSEO.
// Plain fetch only, so the same file runs in Supabase Edge Functions and in local tests.
//
// The DataForSEO login and the request check are in access.ts.
//
//   POST ?action=seed     body { keywords:[...], prompts:[...] }
//   POST ?action=start    queue this month's checks (safe to repeat; only queues what is missing)
//   POST ?action=collect  fetch finished checks
//   GET  (no action)      the report the dashboard reads

import { db, dfs, allowed } from "./access.ts";

const DEPTH = 30;
const MARKETS = {
  uae_en: { location_code: 2784, language_code: "en" },
  uae_ar: { location_code: 2784, language_code: "ar" },
  ksa_en: { location_code: 2682, language_code: "en" },
  ksa_ar: { location_code: 2682, language_code: "ar" },
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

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
  const out = { keywords: 0, prompts: 0 };
  // The competitor list is kept with the app; store it so the monthly run uses the same one
  if (Array.isArray(body.competitors)) {
    const list = body.competitors.map((d) => String(d || "").trim().toLowerCase()).filter((d) => /^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)).slice(0, 6);
    await db("POST", "seo_settings?on_conflict=key", [{ key: "competitors", value: list.join(",") }], "resolution=merge-duplicates,return=minimal");
    out.competitors = list.length;
  }
  if (keywords.length) {
    await db("PATCH", "seo_keywords?active=eq.true", { active: false }, "return=minimal");
    const saved = [];
    for (const part of chunk(keywords, 200)) {
      const rows = part.map((k) => ({ market: k.market, keyword: String(k.keyword).trim(), target_url: k.url || null, active: true }));
      saved.push(...await db("POST", "seo_keywords?on_conflict=market,keyword", rows, "resolution=merge-duplicates,return=representation"));
    }
    out.keywords = saved.length;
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

// Does any link inside this search result block point at the site?
function holdsSite(node, domain) {
  if (Array.isArray(node)) return node.some((n) => holdsSite(n, domain));
  if (!node || typeof node !== "object") return false;
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === "string" && (k === "domain" || k === "url")) {
      const host = (k === "domain" ? v : hostOf(v)).toLowerCase();
      if (onDomain(host, domain)) return true;
    } else if (v && typeof v === "object" && holdsSite(v, domain)) return true;
  }
  return false;
}

function readRank(result, domain) {
  let position = null, url = null;
  const top = [], features = {};
  for (const item of (result && result.items) || []) {
    if (item.type === "organic") {
      const host = String(item.domain || hostOf(item.url)).toLowerCase().replace(/^www\./, "");
      if (!host) continue;
      if (position === null && onDomain(host, domain)) { position = item.rank_group; url = item.url || null; }
      if (item.rank_group <= 10 && !top.some((t) => t.d === host)) top.push({ d: host, p: item.rank_group });
    } else if (item.type && item.type !== "paid") {
      features[item.type] = Boolean(features[item.type]) || holdsSite(item, domain);
    }
  }
  return { position, url, top, features };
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
  const path = kind === "ranks" ? "/v3/serp/google/organic/task_get/advanced/" : "/v3/ai_optimization/chat_gpt/llm_scraper/task_get/advanced/";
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
  let refreshed = 0;
  if (kind === "ranks" && pending.length < limit) {
    const old = await db("GET", `seo_ranks?status=eq.done&top=is.null&task_id=not.is.null&select=id,task_id&order=id.asc&limit=${limit - pending.length}`);
    await pool(old, 8, async (row) => {
      try {
        const res = await dfs("GET", path + encodeURIComponent(row.task_id));
        const task = (res.tasks || [])[0] || {};
        const result = (task.result || [])[0];
        // Results are kept for 30 days. If one is gone, mark it so it is not asked for again.
        const detail = task.status_code === 20000 && result ? readRank(result, cfg.domain) : { top: [], features: {} };
        await db("PATCH", `seo_ranks?id=eq.${row.id}`, detail.position === undefined ? detail : { top: detail.top, features: detail.features, position: detail.position, url: detail.url }, "return=minimal");
        refreshed++;
      } catch (e) { if (/login/i.test(e.message)) throw e; }
    });
  }
  return { done, waiting, failed, refreshed };
}

// ---------- competitor ads (Google Ads Transparency Center) ----------

async function competitorAds(cfg, month) {
  const domains = String(cfg.competitors || "").split(",").map((d) => String(d || "").trim().toLowerCase()).filter(Boolean);
  const out = [];
  let cost = 0;
  for (const domain of [...new Set(domains)]) {
    let total = 0, ads = [], note = null;
    try {
      const res = await dfs("POST", "/v3/serp/google/ads_search/live/advanced", [{ target: domain, depth: 80 }]);
      cost += Number(res.cost) || 0;
      const task = (res.tasks || [])[0] || {};
      const items = (((task.result || [])[0] || {}).items || []).filter((i) => i.type === "ads_search");
      if (task.status_code !== 20000 && !items.length) note = String(task.status_message || "No result").slice(0, 200);
      total = items.length;
      ads = items.slice(0, 60).map((i) => ({
        id: i.creative_id || null, advertiser: i.title || null, advertiser_id: i.advertiser_id || null, verified: Boolean(i.verified),
        format: i.format || null, url: i.url || null, img: (i.preview_image && i.preview_image.url) || null,
        first: i.first_shown || null, last: i.last_shown || null,
      }));
    } catch (e) {
      if (/login/i.test(e.message)) throw e;
      note = String(e.message).slice(0, 200);
    }
    await db("POST", "seo_competitor_ads?on_conflict=domain,month", [{ domain, month, total, ads, note, fetched_at: new Date().toISOString() }], "resolution=merge-duplicates,return=minimal");
    out.push({ domain, total, note });
  }
  return { domains: out, cost: Math.round(cost * 10000) / 10000 };
}

// ---------- entry ----------

Deno.serve(async (req) => {
  try {
    const url = new URL(req.url);
    const cfg = await settings();
    if (!allowed(req, cfg)) return json({ error: "forbidden" }, 403);
    const action = url.searchParams.get("action") || "";
    if (req.method === "GET" && !action) {
      const [report, competitor_ads] = await Promise.all([db("POST", "rpc/seo_report", {}), db("POST", "rpc/seo_competitor_ads_report", {})]);
      return json({ ...report, competitor_ads, competitors: String(cfg.competitors || "").split(",").map((d) => d.trim()).filter(Boolean) });
    }
    if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
    if (action === "seed") return json(await seed(await req.json()));
    if (action === "start") {
      const month = thisMonth();
      return json({ month, ranks: await queue("ranks", month), prompts: await queue("prompts", month), ads: await competitorAds(cfg, month) });
    }
    if (action === "ads") return json(await competitorAds(cfg, thisMonth()));
    if (action === "collect") {
      return json({ ranks: await collectKind("ranks", 100, cfg), prompts: await collectKind("prompts", 20, cfg) });
    }
    return json({ error: "unknown action" }, 400);
  } catch (e) {
    console.error(e && e.message);
    return json({ error: String((e && e.message) || "failed").slice(0, 300) }, 500);
  }
});
