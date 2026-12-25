// Prezlab marketing reports: a small password-protected reporting app.
// No dependencies: Node's built-in http and crypto, and fetch (Node 18+).
//
// Environment variables:
//   DASHBOARD_PASSWORD  the password for signing in (set this in Render, never in code)
//   WINDSOR_API_KEY     Windsor.ai API key used to read GA4, Search Console, Google Ads and Meta Ads
//   REPORT_URL, REPORT_KEY  the website visitor (company identification) data, shared with the visitor dashboard
//   CRUSTDATA_API_KEY   optional; turns on the "Find decision makers" button on organisation pages
//   SEO_URL, SEO_KEY    where the monthly keyword ranking and ChatGPT prompt results are stored
//   SESSION_SECRET      optional; if unset, sessions reset whenever the app restarts
//   WINDSOR_BASE        optional; only for local testing against a mock
'use strict';

const http = require('node:http');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PORT || 3000);
const PASSWORD = process.env.DASHBOARD_PASSWORD || '';
const WINDSOR_KEY = process.env.WINDSOR_API_KEY || '';
const REPORT_URL = process.env.REPORT_URL || '';
const REPORT_KEY = process.env.REPORT_KEY || '';
const VPERIODS = [7, 30, 90];
const CRUSTDATA_KEY = process.env.CRUSTDATA_API_KEY || '';
// Documents shown as tabs. Each is kept encrypted in the repository (the repository is public) and opened with a key held only in the host's settings.
const DOCS = [
  { path: '/productization', file: 'productization.enc', nav: 'Productization Ideas', title: 'What Prezlab should sell in 2027 and beyond', lede: 'What Prezlab should sell in 2027 and beyond, based on what seven big consulting firms say organisations need.', dated: ['2026-12-23', '23 Dec 2026', 'Working draft dated'] },
  { path: '/youtube-partners', file: 'youtube-partners.enc', nav: 'YouTube Partners', title: 'Prezlab YouTube partners and ad placements', lede: 'YouTube channels that reach Prezlab\'s buyers: partner candidates, sponsorships and Google Ads placements.', dated: ['2026-12-17', '17 Dec 2026', 'Built'], webFonts: true },
  { path: '/keyword-map', file: 'keyword-map.enc', nav: 'Keyword Map', title: 'Prezlab new website keyword map', lede: 'Keywords and People Also Ask questions sorted into the pages of the new website, with search volume and CPC for the UAE, KSA and USA.', dated: ['2026-12-25', '25 Dec 2026', 'Researched'], webFonts: true },
].map((doc) => {
  const key = process.env.PRODUCTIZATION_KEY || '';
  if (!/^[a-f0-9]{64}$/.test(key)) return doc;
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'data', doc.file));
    const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    const html = require('node:zlib').gunzipSync(Buffer.concat([d.update(raw.subarray(28)), d.final()]));
    // Only the page's own scripts may run: each is allowed by its exact fingerprint.
    const hashes = [...html.toString('utf8').matchAll(/<script(?![^>]*\btype="application\/json")[^>]*>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${crypto.createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
    const csp = `default-src 'none'; script-src ${hashes.join(' ') || "'none'"}; style-src 'unsafe-inline'${doc.webFonts ? ' https://fonts.googleapis.com' : ''}; font-src data:${doc.webFonts ? ' https://fonts.gstatic.com' : ''}; img-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'`;
    return { ...doc, html, csp };
  } catch (e) { console.error(`[docs] could not open ${doc.file}: ${e.message}`); return doc; }
});
const CRUSTDATA_BASE = process.env.CRUSTDATA_BASE || 'https://api.crustdata.com';
const SEO_URL = process.env.SEO_URL || '';
const SEO_KEY = process.env.SEO_KEY || '';
const WINDSOR_BASE = process.env.WINDSOR_BASE || 'https://connectors.windsor.ai';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const SESSION_HOURS = 12;
const PERIODS = [7, 28, 90];
const CACHE_MINUTES = 30;

// One entry per client. Account IDs are the ones shown in Windsor.ai.
const CLIENTS = {
  prezlab: {
    name: 'Prezlab',
    ga4: '387763418',
    gsc: 'https://prezlab.com/',
    google_ads: '786-938-9143',
    facebook: '900964514051792',
    // Sites whose Google ads are watched on the Competitor ads tab
    competitors: ['presentationexperts.ae', 'ppt.ae', 'rekarda.com'],
    // Facebook Page ID from Windsor's Facebook Leads source
    facebook_leads: '1044165992372428',
    // Lead form answers to show, in order: [[Windsor field IDs, first filled one wins], column heading]
    leadFields: [
      [['full_name'], 'Name'], [['first_name'], 'First name'], [['last_name'], 'Last name'],
      [['work_email', 'email', 'what_is_your_email', 'what_is_your_email_address'], 'Email'],
      [['phone_number', 'phone', 'what_is_your_phone_number'], 'Phone'],
      [['company_name'], 'Company'], [['job_title', 'ما_دورك_في_الجهة؟'], 'Job title or role'],
      [['country'], 'Country'], [['city'], 'City'],
      [['what_work_do_you_need', 'ما_العمل_الذي_تحتاجه؟', 'ما_نوع_الخدمة_التي_تحتاجها؟'], 'Work needed'],
      [['who_is_this_work_for', 'لحساب_من_يُنفَّذ_هذا_العمل؟'], 'Who it is for'],
      [['ما_نطاق_العمل؟'], 'Scope'], [['ما_نوع_الدعم_الذي_تبحث_عنه؟'], 'Support wanted'],
      [['ما_الهدف_من_هذا_المشروع؟'], 'Project goal'], [['ما_نوع_التقرير_الذي_تعمل_عليه؟'], 'Report type'],
      [['ما_حجم_الجهة_أو_الشركة؟'], 'Organisation size'], [['ما_طبيعة_اهتمامكم_بويزردلي؟'], 'Interest in Wizardly'],
      [['هل_ترغب_في_عرض_توضيحي_مخصص؟'], 'Wants a demo'],
      [['are_you_currently_looking_for_presentation_design_services'], 'Looking for design services'],
      [['are_you_looking_for_a_complete_presentation_design_from_scratch_or_do_you_need_enhancements_to_an_existing_one'], 'New or enhancement'],
      [['do_you_have_a_specific_deadline_for_the_presentation_project'], 'Deadline'],
      [['what_is_the_purpose_of_your_presentation_and_who_is_your_target_audience'], 'Purpose and audience'],
    ],
    // Used if Windsor rejects the full list above
    leadFieldsBasic: ['full_name', 'first_name', 'last_name', 'email', 'phone_number', 'city'],
  },
};

// ---------- helpers ----------

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (v) => Number(v || 0).toLocaleString('en-GB');

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('hex');
}
function makeSession() {
  const expires = String(Date.now() + SESSION_HOURS * 3600 * 1000);
  return `${expires}.${sign(expires)}`;
}
function validSession(cookieHeader) {
  const m = /(?:^|;\s*)rv_session=([^;]+)/.exec(cookieHeader || '');
  if (!m) return false;
  const [expires, mac] = m[1].split('.');
  if (!expires || !mac || !safeEqual(mac, sign(expires))) return false;
  return Number(expires) > Date.now();
}

// Slow down password guessing: 8 attempts per address per 15 minutes
const attempts = new Map();
function tooManyAttempts(ip) {
  const now = Date.now();
  const recent = (attempts.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  attempts.set(ip, recent);
  return recent.length >= 8;
}
function noteAttempt(ip) {
  const list = attempts.get(ip) || [];
  list.push(Date.now());
  attempts.set(ip, list);
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const HEADERS = {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src data: https://newsite.prezlab.com https://*.fbcdn.net https://tpc.googlesyndication.com; form-action 'self'; frame-src 'self'; base-uri 'none'",
    'x-robots-tag': 'noindex, nofollow',
    };
function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...HEADERS, ...headers });
  res.end(body);
}
const redirect = (res, to, headers = {}) => send(res, 303, '', { location: to, ...headers });
// ---------- pages ----------

const LOGO = 'https://newsite.prezlab.com/wp-content/uploads/2026/09/prezlab-Logo.png.webp';
const FONT = 'https://fonts.googleapis.com/css2?family=Figtree:wght@400;500;600;700&display=swap';

// Prezlab brand: deep teal ground, pale aqua accent, Figtree, square buttons, 12px cards
const CSS = `
:root { color-scheme: dark; --bg:#002528; --panel:#00363B; --fg:#FFFFFF; --muted:#9FC7CC; --line:rgba(182,237,243,.16); --accent:#B6EDF3; --ink:#0B2427; --bar:rgba(182,237,243,.28); --bad:#FFB4AB; }
* { box-sizing: border-box; }
body { margin:0; background:var(--bg); color:var(--fg); font:16px/1.5 Figtree, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
.wrap { max-width:1180px; margin:0 auto; padding:24px 16px 56px; display:flex; flex-direction:column; gap:20px; }
.brand { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; padding-bottom:16px; border-bottom:1px solid var(--line); }
.brand img { height:28px; width:auto; display:block; color:var(--accent); font-weight:700; }
.top { display:flex; flex-wrap:wrap; gap:12px; align-items:flex-end; justify-content:space-between; }
h1 { font-size:26px; line-height:1.15; font-weight:700; letter-spacing:.04em; text-transform:uppercase; margin:0 0 6px; }
h2 { font-size:15px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; color:var(--accent); margin:0 0 4px; }
.lede, .note, .sub { color:var(--muted); margin:0; }
.note { font-size:13px; margin-bottom:12px; }
.sub { font-size:13px; margin-top:4px; }
.lede b { color:var(--fg); font-weight:600; }
.tools { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.pill { display:inline-block; padding:7px 14px; border:1px solid var(--line); border-radius:0; color:var(--fg); text-decoration:none; font-size:13px; font-weight:600; background:transparent; }
.pill.on { background:var(--accent); border-color:var(--accent); color:var(--ink); }
button.pill { cursor:pointer; font-family:inherit; }
.tiles { display:grid; grid-template-columns:repeat(auto-fit, minmax(160px, 1fr)); gap:12px; }
.two { display:grid; grid-template-columns:repeat(auto-fit, minmax(300px, 1fr)); gap:20px; }
.card { background:var(--panel); border-radius:12px; padding:20px; min-width:0; }
.label { font-size:13px; color:var(--muted); margin:0 0 4px; }
.big { font-size:32px; line-height:1.1; font-weight:600; color:var(--accent); font-variant-numeric:tabular-nums; }
.scroll { overflow-x:auto; }
table { width:100%; border-collapse:collapse; font-size:15px; }
th { text-align:left; font-size:12px; font-weight:600; letter-spacing:.04em; text-transform:uppercase; color:var(--muted); padding:6px 10px; border-bottom:1px solid var(--line); white-space:nowrap; }
td { padding:10px; border-bottom:1px solid var(--line); vertical-align:top; }
tr:last-child td { border-bottom:0; }
.r { text-align:right; font-variant-numeric:tabular-nums; white-space:nowrap; }
.name { font-weight:600; min-width:170px; }
.page { overflow-wrap:anywhere; min-width:170px; }
.when, .dim { white-space:nowrap; color:var(--muted); }
.tag { display:inline-block; margin-left:8px; padding:1px 7px; font-size:11px; font-weight:700; letter-spacing:.04em; text-transform:uppercase; background:var(--accent); color:var(--ink); vertical-align:middle; }
.tag.alt { background:transparent; color:var(--accent); border:1px solid var(--accent); }
.score { display:inline-block; padding:2px 8px; font-size:12px; font-weight:700; letter-spacing:.03em; white-space:nowrap; }
.score.hot { background:#FFB86B; color:#2A1600; }
.score.warm { background:var(--accent); color:var(--ink); }
.score.cold { border:1px solid var(--line); color:var(--muted); }
.big.small { font-size:20px; line-height:1.6; }
td a { color:var(--fg); text-decoration:underline; text-decoration-color:var(--accent); text-underline-offset:3px; }
.visit { border-top:1px solid var(--line); padding-top:14px; margin-top:14px; }
.visit-head { margin:0 0 8px; font-weight:600; color:var(--accent); font-size:14px; }
.steps { list-style:none; margin:0; padding:0; font-size:15px; }
.steps li { display:grid; grid-template-columns:28px 76px minmax(0, 1fr) 96px 76px; gap:10px; padding:7px 0; border-bottom:1px solid var(--line); align-items:start; }
.steps li:last-child { border-bottom:0; }
.steps .steps-head { font-size:12px; font-weight:600; letter-spacing:.04em; text-transform:uppercase; color:var(--muted); }
.steps .n { color:var(--muted); font-variant-numeric:tabular-nums; }
.acts { display:flex; flex-wrap:wrap; gap:6px; margin-top:6px; }
.act { display:inline-block; padding:2px 8px; font-size:12px; font-weight:600; background:var(--accent); color:var(--ink); }
h2 a { color:var(--accent); }
@media (max-width:560px) { .steps li { grid-template-columns:22px 62px minmax(0, 1fr) 64px; } .steps li span:last-child { display:none; } }
.bars { display:flex; flex-direction:column; gap:10px; }
.bar { display:grid; grid-template-columns:minmax(110px, 38%) 1fr minmax(3ch, auto); gap:10px; align-items:center; font-size:15px; }
.bar span:first-child { overflow-wrap:anywhere; }
.track { height:8px; background:rgba(182,237,243,.10); overflow:hidden; }
.fill { height:100%; min-width:2px; background:var(--bar); }
.fill.id { background:var(--accent); }
.empty { color:var(--muted); margin:0; }
.error { color:var(--bad); margin:0; }
.login { max-width:380px; margin:10vh auto 0; }
.login img { height:30px; margin-bottom:24px; display:block; color:var(--accent); font-weight:700; }
.login label { display:block; font-size:13px; color:var(--muted); margin:16px 0 6px; }
.login input { width:100%; padding:11px 12px; border:1px solid var(--line); border-radius:0; background:var(--bg); color:var(--fg); font:inherit; }
.login input:focus { outline:2px solid var(--accent); outline-offset:1px; }
.login button { margin-top:18px; width:100%; padding:12px; border:0; border-radius:0; background:var(--accent); color:var(--ink); font:inherit; font-weight:700; cursor:pointer; }
a { color:var(--accent); }
code { color:var(--accent); }
`;

function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>${esc(title)}</title><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="${FONT}"><style>${CSS}${CSS2}</style><script src="/app.js" defer></script></head><body>${body}</body></html>`;
}
const logo = `<img src="${LOGO}" alt="Prezlab" height="28">`;

function loginPage(message) {
  return page('Sign in', `<div class="wrap"><div class="card login">
    ${logo}
    <h1>Marketing reports</h1>
    <p class="lede">Sign in to see the reports.</p>
    ${message ? `<p class="error" role="alert">${esc(message)}</p>` : ''}
    <form method="post" action="/login">
      <label for="password">Password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
      <button type="submit">Sign in</button>
    </form></div></div>`);
}

function setupPage(missing) {
  return page('Setup needed', `<div class="wrap"><div class="card login">
    ${logo}
    <h1>Setup needed</h1>
    <p class="lede">This dashboard isn't configured yet. In Render, open this service's Environment page and add:</p>
    <ul>${missing.map((m) => `<li><code>${esc(m)}</code></li>`).join('')}</ul>
    <p class="note">The app restarts by itself after you save.</p></div></div>`);
}

const CSS2 = `
.nav { display:flex; gap:8px; flex-wrap:wrap; }
.tiles .big { font-size:26px; white-space:nowrap; }
.tiles { grid-template-columns:repeat(auto-fit, minmax(190px, 1fr)); }
.delta { font-size:13px; color:var(--muted); margin:6px 0 0; font-variant-numeric:tabular-nums; }
.delta b { color:var(--fg); font-weight:600; }
.chart { width:100%; height:auto; display:block; }
.chart .line { fill:none; stroke:var(--accent); stroke-width:2; stroke-linejoin:round; stroke-linecap:round; }
.chart .area { fill:rgba(182,237,243,.10); }
.chart .grid { stroke:var(--line); stroke-width:1; }
.chart text { fill:var(--muted); font-size:11px; font-family:inherit; }
.src { display:flex; align-items:baseline; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:12px; }
.src a { font-size:13px; font-weight:600; }
.move { font-weight:600; white-space:nowrap; }
.subhead { margin:22px 0 10px; font-size:15px; letter-spacing:.06em; text-transform:uppercase; color:var(--accent); }
.more li { line-height:1.5; }
.byline { margin:0; font-size:12px; letter-spacing:.02em; color:var(--muted); opacity:.85; text-align:right; }
.brand .tools { justify-content:flex-end; gap:14px; }
.stamp { display:flex; align-items:center; flex-wrap:wrap; gap:8px; margin:8px 0 0; font-size:13px; color:var(--muted); }
.stamp time { color:var(--fg); font-weight:600; }
.wrap:has(.docframe) .nav.main { position:static; }
.docframe { display:block; width:100%; height:calc(100vh - 24px); min-height:640px; scroll-margin-top:12px; border:1px solid rgba(182,237,243,.25); border-radius:12px; background:#fff; }
.stamp .dot { width:8px; height:8px; border-radius:50%; background:#8EF0B4; box-shadow:0 0 0 0 rgba(142,240,180,.6); animation:pulse 2.4s ease-out infinite; flex:none; }
@keyframes pulse { to { box-shadow:0 0 0 9px rgba(142,240,180,0); } }
@media (max-width:700px) { .byline { text-align:left; flex-basis:100%; order:3; } }
/* Motion: small, quick, and off for anyone who asks for less of it */
@view-transition { navigation: auto; }
.nav.main .pill.on { view-transition-name: nav-pill; }
.periods .pill.on { view-transition-name: period-pill; }
.markets .pill.on { view-transition-name: market-pill; }
::view-transition-group(nav-pill), ::view-transition-group(period-pill), ::view-transition-group(market-pill) { animation-duration:.32s; animation-timing-function:cubic-bezier(.3,1.3,.5,1); }
::view-transition-old(root), ::view-transition-new(root) { animation-duration:.18s; }
.pill { transition:background .15s ease, transform .18s cubic-bezier(.3,1.4,.5,1), box-shadow .18s ease; will-change:transform; }
.pill:hover { transform:translateY(-1px); }
.pill:active { transform:scale(.94, .9); }
.card, .ad { transition:transform .25s cubic-bezier(.2,.8,.2,1), box-shadow .25s ease, border-color .25s ease; }
.tiles .card:hover, .ad:hover { transform:translateY(-3px); border-color:rgba(255,255,255,.3); box-shadow:inset 0 1px 0 rgba(255,255,255,.28), 0 18px 40px rgba(0,0,0,.3); }
tbody tr { transition:background .12s ease; }
tbody tr:hover { background:rgba(255,255,255,.05); }
.wrap:not(#sk) > * { animation:rise .4s cubic-bezier(.2,.8,.2,1) both; }
.wrap:not(#sk) > *:nth-child(3) { animation-delay:.04s; } .wrap:not(#sk) > *:nth-child(4) { animation-delay:.08s; } .wrap:not(#sk) > *:nth-child(5) { animation-delay:.12s; } .wrap:not(#sk) > *:nth-child(n+6) { animation-delay:.16s; }
@keyframes rise { from { opacity:0; transform:translateY(10px); } to { opacity:1; transform:none; } }
.sk { border-radius:8px; background:linear-gradient(100deg, rgba(255,255,255,.07) 30%, rgba(255,255,255,.17) 50%, rgba(255,255,255,.07) 70%); background-size:220% 100%; animation:shimmer 1.3s linear infinite; }
@keyframes shimmer { from { background-position:120% 0; } to { background-position:-100% 0; } }
.wait { position:fixed; left:50%; bottom:20px; transform:translateX(-50%); margin:0; padding:8px 16px; border-radius:999px; font-size:13px; color:var(--fg); background:rgba(0,37,40,.8); border:1px solid rgba(255,255,255,.16); -webkit-backdrop-filter:blur(12px); backdrop-filter:blur(12px); }
details.more > ol { transform-origin:top left; animation:grow .22s cubic-bezier(.2,.9,.3,1.2); }
@keyframes grow { from { opacity:0; transform:scale(.96, .8); } to { opacity:1; transform:none; } }
.more summary { transition:color .15s ease; }
.finder { display:flex; align-items:center; gap:10px; margin:0 0 12px; }
.finder input { width:42px; padding:9px 12px 9px 38px; border-radius:999px; border:1px solid rgba(255,255,255,.16); color:var(--fg); font:inherit; font-size:14px; cursor:pointer; transition:width .32s cubic-bezier(.3,1.2,.4,1), background-color .2s ease; background:rgba(255,255,255,.07) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' fill='none' stroke='%23B6EDF3' stroke-width='2' stroke-linecap='round'%3E%3Ccircle cx='7' cy='7' r='5'/%3E%3Cpath d='m11 11 4 4'/%3E%3C/svg%3E") no-repeat 13px 50%; }
.finder input::placeholder { color:transparent; transition:color .2s ease; }
.finder input:focus, .finder input:not(:placeholder-shown) { width:min(320px, 100%); cursor:text; outline:2px solid var(--accent); outline-offset:1px; background-color:rgba(255,255,255,.12); }
.finder input:focus::placeholder { color:var(--muted); }
.finder output { font-size:13px; color:var(--muted); }
/* Liquid switch: a glass bubble that stretches as it crosses, with water rising behind it */
.switch { display:inline-flex; align-items:center; gap:10px; font-size:13px; font-weight:600; cursor:pointer; user-select:none; }
.switch input { position:absolute; opacity:0; width:1px; height:1px; }
.switch-track { position:relative; width:54px; height:30px; flex:none; border-radius:999px; overflow:hidden; background:rgba(0,0,0,.28); border:1px solid rgba(255,255,255,.2); box-shadow:inset 0 2px 6px rgba(0,0,0,.45), inset 0 -1px 0 rgba(255,255,255,.12); }
.switch-water { position:absolute; left:-10%; right:-10%; bottom:0; height:0; background:linear-gradient(180deg, rgba(182,237,243,.95), rgba(40,170,190,.9)); transition:height .5s cubic-bezier(.3,1.3,.5,1); border-radius:45% 55% 0 0 / 30% 30% 0 0; }
.switch-water::before { content:""; position:absolute; left:0; right:0; top:-5px; height:10px; background:radial-gradient(12px 7px at 20% 100%, rgba(182,237,243,.95) 98%, transparent), radial-gradient(12px 7px at 60% 100%, rgba(182,237,243,.95) 98%, transparent), radial-gradient(12px 7px at 100% 100%, rgba(182,237,243,.95) 98%, transparent); animation:slosh 2.6s ease-in-out infinite alternate; }
@keyframes slosh { from { transform:translateX(-6px); } to { transform:translateX(6px); } }
.switch-bubble { position:absolute; top:3px; left:3px; width:22px; height:22px; border-radius:999px; background:radial-gradient(circle at 32% 28%, rgba(255,255,255,.95), rgba(255,255,255,.35) 38%, rgba(255,255,255,.12) 70%); border:1px solid rgba(255,255,255,.55); box-shadow:0 2px 6px rgba(0,0,0,.35), inset 0 -3px 6px rgba(255,255,255,.25); -webkit-backdrop-filter:blur(4px); backdrop-filter:blur(4px); transition:left .38s cubic-bezier(.3,1.4,.5,1), width .19s ease, border-radius .19s ease; }
.switch input:checked + .switch-track .switch-water { height:78%; }
.switch input:checked + .switch-track .switch-bubble { left:27px; }
.switch:active .switch-bubble { width:30px; }
.switch:active input:checked + .switch-track .switch-bubble { left:19px; }
.switch input:focus-visible + .switch-track { outline:2px solid var(--accent); outline-offset:2px; }
.calm *, .calm *::before, .calm *::after { animation:none !important; transition:none !important; }
.calm .reveal { opacity:1; transform:none; filter:none; }
.calm .tiles .card, .calm .pill:hover { transform:none; }
/* Liquid glass: light that follows the pointer, panels that respond, a background that drifts */
body::after { content:""; position:fixed; inset:-20%; z-index:-1; pointer-events:none; background:
  radial-gradient(34vw 34vw at 22% 30%, rgba(120,235,245,.16), transparent 60%),
  radial-gradient(30vw 30vw at 78% 64%, rgba(40,150,255,.14), transparent 60%),
  radial-gradient(26vw 26vw at 55% 12%, rgba(182,237,243,.12), transparent 60%);
  filter:blur(30px); transform:translate3d(0, calc(var(--sy, 0) * -0.12px), 0); animation:drift 26s ease-in-out infinite alternate; }
@keyframes drift { from { background-position:0 0, 0 0, 0 0; } to { background-position:6vw 4vw, -5vw -6vw, 3vw 7vw; } }
body::before { transform:translate3d(0, calc(var(--sy, 0) * -0.05px), 0) scale(1.12); }
.card::after, .ad::after { content:""; position:absolute; inset:0; border-radius:inherit; pointer-events:none; opacity:0; transition:opacity .3s ease;
  background:radial-gradient(240px circle at var(--mx, 50%) var(--my, 50%), rgba(255,255,255,.20), rgba(182,237,243,.07) 45%, transparent 70%); }
.card:hover::after, .ad:hover::after { opacity:1; }
.ad { position:relative; overflow:hidden; }
.ad > * { position:relative; }
.card:hover, .ad:hover { border-color:rgba(255,255,255,.32); -webkit-backdrop-filter:blur(28px) saturate(190%); backdrop-filter:blur(28px) saturate(190%); }
.tiles .card { transform:perspective(700px) rotateX(var(--rx, 0deg)) rotateY(var(--ry, 0deg)) translateY(var(--lift, 0)); transform-style:preserve-3d; }
.tiles .card:hover { --lift:-3px; transform:perspective(700px) rotateX(var(--rx, 0deg)) rotateY(var(--ry, 0deg)) translateY(var(--lift, 0)); }
.tiles .card .big { transition:text-shadow .3s ease; }
.tiles .card:hover .big { text-shadow:0 0 22px rgba(182,237,243,.55); }
.nav.main { position:sticky; top:10px; z-index:20; padding:6px; margin:-6px; border-radius:28px; border:1px solid transparent; transition:background .3s ease, border-color .3s ease, box-shadow .3s ease, backdrop-filter .3s ease; }
.nav.main.stuck { background:rgba(0,45,49,.55); border-color:rgba(255,255,255,.18); -webkit-backdrop-filter:blur(26px) saturate(180%); backdrop-filter:blur(26px) saturate(180%); box-shadow:inset 0 1px 0 rgba(255,255,255,.22), 0 14px 34px rgba(0,0,0,.35); }
.reveal { animation:none !important; opacity:0; transform:translateY(22px) scale(.985); filter:blur(6px); transition:opacity .6s ease, transform .6s cubic-bezier(.2,.8,.2,1), filter .6s ease; }
.reveal.in { opacity:1; transform:none; filter:none; }
@media print { .reveal { opacity:1; transform:none; filter:none; } .nav.main { position:static; } }
.chartbox { position:relative; cursor:crosshair; }
.probe-line { stroke:rgba(182,237,243,.55); stroke-width:1; stroke-dasharray:3 4; }
.probe-dot { fill:var(--accent); stroke:rgba(0,37,40,.9); stroke-width:2; filter:drop-shadow(0 0 6px rgba(182,237,243,.9)); }
.tip { position:absolute; top:0; left:0; pointer-events:none; padding:7px 12px; border-radius:14px; font-size:13px; white-space:nowrap; color:var(--fg); background:rgba(0,45,49,.72); border:1px solid rgba(255,255,255,.22); -webkit-backdrop-filter:blur(16px) saturate(170%); backdrop-filter:blur(16px) saturate(170%); box-shadow:inset 0 1px 0 rgba(255,255,255,.25), 0 10px 24px rgba(0,0,0,.35); transition:transform .12s ease-out; }
.tip b { color:var(--accent); }
.track .fill, .pill.on { background-image:linear-gradient(120deg, rgba(255,255,255,0) 30%, rgba(255,255,255,.55) 50%, rgba(255,255,255,0) 70%); background-size:250% 100%; background-position:120% 0; background-repeat:no-repeat; }
.pill.on:hover { background-position:-60% 0; transition:background-position .7s ease, transform .18s cubic-bezier(.3,1.4,.5,1); }
@media (prefers-reduced-transparency: reduce) { .nav.main.stuck, .tip { -webkit-backdrop-filter:none; backdrop-filter:none; background:#00363B; } }
@media (prefers-reduced-motion: reduce) { body::after { animation:none; transform:none; } body::before { transform:none; } .reveal { opacity:1; transform:none; filter:none; } .tiles .card { transform:none; } }
@media (prefers-reduced-motion: reduce) { *, ::view-transition-group(*), ::view-transition-old(*), ::view-transition-new(*) { animation:none !important; transition:none !important; } .pill:hover, .pill:active, .tiles .card:hover, .ad:hover { transform:none; } }
.more { margin-top:14px; border-top:1px solid var(--line); padding-top:12px; font-size:14px; }
.more summary { cursor:pointer; font-weight:600; color:var(--accent); }
.more ol { margin:10px 0 0; padding-left:22px; display:flex; flex-direction:column; gap:6px; }
.ads { display:grid; grid-template-columns:repeat(auto-fit, minmax(340px, 1fr)); gap:16px; }
.ad { background:rgba(255,255,255,.07); border:1px solid rgba(255,255,255,.16); border-radius:22px; padding:18px; -webkit-backdrop-filter:blur(22px) saturate(160%); backdrop-filter:blur(22px) saturate(160%); box-shadow:inset 0 1px 0 rgba(255,255,255,.22), 0 10px 30px rgba(0,0,0,.22); min-width:0; }
.ad-top { display:flex; gap:14px; align-items:flex-start; margin-bottom:12px; }
.ad-top img, .ad-noimg { width:96px; height:96px; flex:none; border-radius:14px; object-fit:cover; background:rgba(0,0,0,.25); }
.ad-noimg { display:flex; align-items:center; justify-content:center; font-size:12px; color:var(--muted); }
.gad img { width:100%; height:auto; max-height:260px; object-fit:contain; border-radius:12px; background:#fff; margin-bottom:10px; display:block; }
.ad-noimg.wide { width:100%; height:120px; margin-bottom:10px; }
.serp { margin:12px 0; padding:14px; border-radius:14px; background:rgba(0,0,0,.22); border:1px solid rgba(255,255,255,.1); }
.serp p { margin:0; }
.serp-url { font-size:12px; color:var(--muted); overflow-wrap:anywhere; }
.serp-title { font-size:17px; font-weight:600; color:var(--accent); margin:4px 0 !important; }
.serp-desc { font-size:14px; }
.more ol + ol { border-top:1px solid var(--line); padding-top:10px; }
.ad h3 { margin:0; font-size:16px; line-height:1.3; overflow-wrap:anywhere; }
.adtext { margin:0 0 12px; white-space:pre-line; overflow-wrap:anywhere; }
.adstats { display:grid; grid-template-columns:repeat(auto-fit, minmax(92px, 1fr)); gap:10px; margin:14px 0 0; padding-top:14px; border-top:1px solid var(--line); }
.adstats dt { font-size:12px; color:var(--muted); }
.adstats dd { margin:2px 0 0; font-weight:600; color:var(--accent); font-variant-numeric:tabular-nums; }
.score { border-radius:999px; }
td.page:first-child { min-width:240px; }
.move.up { color:#8EF0B4; }
.move.down { color:var(--bad); }

/* Liquid glass: soft colour behind, frosted translucent panels in front */
body { background:#001a1d; min-height:100vh; }
body::before { content:""; position:fixed; inset:0; z-index:-1; background:
  radial-gradient(60vw 50vh at 12% 8%, rgba(182,237,243,.30), transparent 62%),
  radial-gradient(50vw 55vh at 92% 22%, rgba(0,160,170,.38), transparent 60%),
  radial-gradient(60vw 60vh at 55% 105%, rgba(90,200,255,.22), transparent 62%),
  linear-gradient(160deg, #00292d, #001316); }
.card, .pill, .login input { background:rgba(255,255,255,.07); border:1px solid rgba(255,255,255,.16); -webkit-backdrop-filter:blur(22px) saturate(160%); backdrop-filter:blur(22px) saturate(160%); box-shadow:inset 0 1px 0 rgba(255,255,255,.22), inset 0 -1px 0 rgba(255,255,255,.04), 0 10px 30px rgba(0,0,0,.22); }
.card { border-radius:22px; position:relative; overflow:hidden; }
.card::before { content:""; position:absolute; inset:0; pointer-events:none; border-radius:inherit; background:linear-gradient(135deg, rgba(255,255,255,.14), rgba(255,255,255,0) 38%); }
.card > * { position:relative; }
.pill { border-radius:999px; transition:background .15s ease; }
.pill:hover { background:rgba(255,255,255,.14); }
.pill.on { background:rgba(182,237,243,.92); border-color:rgba(255,255,255,.6); color:var(--ink); }
.pill:focus-visible, a:focus-visible { outline:2px solid var(--accent); outline-offset:2px; }
.login button { border-radius:999px; }
.login input { border-radius:12px; }
.brand { border-bottom-color:rgba(255,255,255,.14); }
.tag, .act { border-radius:999px; }
td a[href^="mailto"], td a[href^="tel"] { white-space:nowrap; }
@media (prefers-reduced-transparency: reduce) { .card, .pill, .login input { -webkit-backdrop-filter:none; backdrop-filter:none; background:#00363B; } }
@media (prefers-reduced-motion: reduce) { .pill { transition:none; } }
`;

// ---------- dates ----------

const DAY = 86400000;
const iso = (d) => d.toISOString().slice(0, 10);
// Complete days only, in Dubai time: the range ends yesterday.
function ranges(days) {
  const todayDubai = new Date(Date.now() + 4 * 3600 * 1000);
  const end = new Date(Date.UTC(todayDubai.getUTCFullYear(), todayDubai.getUTCMonth(), todayDubai.getUTCDate()) - DAY);
  const start = new Date(end.getTime() - (days - 1) * DAY);
  const prevEnd = new Date(start.getTime() - DAY);
  const prevStart = new Date(prevEnd.getTime() - (days - 1) * DAY);
  return { cur: [iso(start), iso(end)], prev: [iso(prevStart), iso(prevEnd)] };
}
const fmtDay = (s) => new Date(`${s}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

// ---------- Windsor.ai ----------

const cache = new Map();
// Remembers, per page load, the oldest answer used, so each tab can say when its numbers were fetched
const fetchClock = new AsyncLocalStorage();
const noteFetch = (at) => { const c = fetchClock.getStore(); if (c) c.oldest = Math.min(c.oldest, at); };
async function windsor(connector, account, fields, [from, to]) {
  const key = [connector, account, fields.join(','), from, to].join('|');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MINUTES * 60000) { noteFetch(hit.at); return hit.rows; }
  const qs = new URLSearchParams({ api_key: WINDSOR_KEY, fields: fields.join(','), date_from: from, date_to: to, select_accounts: account });
  let res;
  try {
    res = await fetch(`${WINDSOR_BASE}/${connector}?${qs}`, { signal: AbortSignal.timeout(90000) });
  } catch (e) {
    // Never include the URL in errors: it carries the API key.
    throw new Error(e && e.name === 'TimeoutError' ? 'Windsor.ai took too long to answer' : 'Could not reach Windsor.ai');
  }
  if (!res.ok) throw new Error(`Windsor.ai answered with status ${res.status}`);
  let body;
  try { body = await res.json(); } catch { throw new Error('Windsor.ai sent an unreadable answer'); }
  const rows = Array.isArray(body) ? body : body && Array.isArray(body.data) ? body.data : null;
  if (!rows) throw new Error('Windsor.ai sent an unexpected answer');
  cache.set(key, { at: Date.now(), rows });
  noteFetch(Date.now());
  if (cache.size > 400) cache.delete(cache.keys().next().value);
  return rows;
}

const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const sum = (rows, k) => rows.reduce((a, r) => a + n(r[k]), 0);
const top = (rows, k, limit) => [...rows].sort((a, b) => n(b[k]) - n(a[k])).slice(0, limit);
const byDate = (rows) => [...rows].sort((a, b) => String(a.date).localeCompare(String(b.date)));
const first = (rows) => rows[0] || {};

async function loadGa4(c, r) {
  const T = ['sessions', 'totalusers', 'engaged_sessions', 'screen_page_views', 'conversions'];
  const [cur, prev, daily, channels, pages, landing] = await Promise.all([
    windsor('googleanalytics4', c.ga4, T, r.cur),
    windsor('googleanalytics4', c.ga4, T, r.prev),
    windsor('googleanalytics4', c.ga4, ['date', 'sessions'], r.cur),
    windsor('googleanalytics4', c.ga4, ['session_default_channel_group', 'sessions', 'engaged_sessions', 'conversions'], r.cur),
    windsor('googleanalytics4', c.ga4, ['page_path', 'screen_page_views'], r.cur),
    windsor('googleanalytics4', c.ga4, ['landing_page', 'sessions', 'engaged_sessions', 'conversions'], r.cur),
  ]);
  // Events are an extra: if they fail, the rest of the page still shows
  const E = ['event_name', 'event_count', 'conversions', 'totalusers'];
  const extra = (p) => p.catch((e) => { console.error(`[ga4 events] ${e.message}`); return null; });
  const [evCur, evPrev, keyChannels, evPages] = await Promise.all([
    extra(windsor('googleanalytics4', c.ga4, E, r.cur)),
    extra(windsor('googleanalytics4', c.ga4, E, r.prev)),
    extra(windsor('googleanalytics4', c.ga4, ['event_name', 'session_default_channel_group', 'conversions'], r.cur)),
    extra(windsor('googleanalytics4', c.ga4, ['event_name', 'page_path', 'event_count'], r.cur)),
  ]);
  const events = evCur ? { rows: top(evCur, 'event_count', 200), prev: new Map((evPrev || []).map((e) => [e.event_name, e])), hasPrev: Boolean(evPrev), keyChannels: keyChannels || [], pages: evPages || [] } : null;
  const tot = (rows) => { const t = first(rows); return { sessions: n(t.sessions), users: n(t.totalusers), engaged: n(t.engaged_sessions), views: n(t.screen_page_views), keyEvents: n(t.conversions) }; };
  return { cur: tot(cur), prev: tot(prev), daily: byDate(daily), channels: top(channels, 'sessions', 12), pages: top(pages, 'screen_page_views', 15), landing: top(landing, 'sessions', 15), events };
}

async function loadGsc(c, r) {
  const D = ['date', 'clicks', 'impressions', 'position'];
  const M = ['clicks', 'impressions', 'ctr', 'position'];
  const [daily, prevDaily, queries, pages, countries] = await Promise.all([
    windsor('searchconsole', c.gsc, D, r.cur),
    windsor('searchconsole', c.gsc, D, r.prev),
    windsor('searchconsole', c.gsc, ['query', ...M], r.cur),
    windsor('searchconsole', c.gsc, ['page', ...M], r.cur),
    windsor('searchconsole', c.gsc, ['country', 'clicks', 'impressions'], r.cur),
  ]);
  const G = ['gen_ai_impressions', 'gen_ai_clicks'];
  const extra = (p) => p.catch((e) => { console.error(`[gsc ai] ${e.message}`); return null; });
  const [gDaily, gPrev, gPages, gCountries] = await Promise.all([
    extra(windsor('searchconsole', c.gsc, ['date', ...G], r.cur)),
    extra(windsor('searchconsole', c.gsc, ['date', ...G], r.prev)),
    extra(windsor('searchconsole', c.gsc, ['page', ...G], r.cur)),
    extra(windsor('searchconsole', c.gsc, ['country', ...G], r.cur)),
  ]);
  const gTot = (rows) => ({ impressions: sum(rows || [], 'gen_ai_impressions'), clicks: sum(rows || [], 'gen_ai_clicks') });
  const genAi = gDaily ? { cur: gTot(gDaily), prev: gTot(gPrev), hasPrev: Boolean(gPrev), daily: byDate(gDaily), pages: top((gPages || []).filter((p) => n(p.gen_ai_impressions) > 0), 'gen_ai_impressions', 20), countries: top((gCountries || []).filter((p) => n(p.gen_ai_impressions) > 0), 'gen_ai_impressions', 10) } : null;
  const tot = (rows) => {
    const clicks = sum(rows, 'clicks'); const impressions = sum(rows, 'impressions');
    const weighted = rows.reduce((a, x) => a + n(x.position) * n(x.impressions), 0);
    return { clicks, impressions, ctr: impressions ? clicks / impressions : 0, position: impressions ? weighted / impressions : 0, days: rows.length };
  };
  return { cur: tot(daily), prev: tot(prevDaily), daily: byDate(daily), queries: top(queries, 'clicks', 25), opportunities: top(queries.filter((q) => n(q.position) > 3 && n(q.position) <= 20), 'impressions', 15), pages: top(pages, 'clicks', 15), countries: top(countries, 'clicks', 10), genAi };
}

async function loadAds(c, r) {
  const T = ['spend', 'clicks', 'impressions', 'conversions'];
  const AD = ['ad_group_ad_ad_id', 'campaign', 'ad_group_name', 'ad_group_ad_status', 'ad_group_ad_ad_type', 'ad_group_ad_ad_strength', 'ad_group_ad_ad_responsive_search_ad_headlines', 'ad_group_ad_ad_responsive_search_ad_descriptions', 'ad_group_ad_ad_final_urls', 'spend', 'clicks', 'impressions', 'conversions'];
  const adsLoad = windsor('google_ads', c.google_ads, AD, r.cur).then((rows) => ({ rows: top(rows, 'spend', 60) })).catch((e) => { console.error(`[google ads] ${e.message}`); return { error: e.message, rows: [] }; });
  const [cur, prev, daily, campaigns, ads] = await Promise.all([
    windsor('google_ads', c.google_ads, T, r.cur),
    windsor('google_ads', c.google_ads, T, r.prev),
    windsor('google_ads', c.google_ads, ['date', 'spend'], r.cur),
    windsor('google_ads', c.google_ads, ['campaign', ...T, 'account_currency_code'], r.cur),
    adsLoad,
  ]);
  const tot = (rows) => { const t = first(rows); return { spend: n(t.spend), clicks: n(t.clicks), impressions: n(t.impressions), conversions: n(t.conversions) }; };
  return { cur: tot(cur), prev: tot(prev), daily: byDate(daily), campaigns: top(campaigns, 'spend', 30), currency: first(campaigns).account_currency_code || '', ads };
}

async function loadLeads(c, r) {
  if (!c.facebook_leads) return { connected: false, rows: [] };
  const base = ['id', 'created_time', 'campaign', 'ad_name', 'form_name'];
  try {
    let rows;
    try {
      rows = await windsor('facebook_leads', c.facebook_leads, [...base, ...c.leadFields.flatMap((f) => f[0])], r.cur);
    } catch (e) {
      console.error(`[leads] full field list failed (${e.message}); using the basic list`);
      rows = await windsor('facebook_leads', c.facebook_leads, [...base, ...c.leadFieldsBasic], r.cur);
    }
    const sorted = [...rows].sort((a, b) => String(b.created_time).localeCompare(String(a.created_time)));
    return { connected: true, total: sorted.length, rows: sorted.slice(0, 300) };
  } catch (e) { console.error(`[leads] ${e.message}`); return { connected: true, error: e.message, rows: [] }; }
}

async function loadMeta(c, r) {
  const T = ['spend', 'impressions', 'reach', 'link_clicks', 'actions_lead'];
  const AD = ['ad_id', 'ad_name', 'adset_name', 'campaign', 'effective_status', 'body', 'title', 'thumbnail_url', 'object_type', 'call_to_action_type', 'ad_preview_shareable_link', 'spend', 'impressions', 'reach', 'link_clicks', 'actions_lead'];
  const adsLoad = windsor('facebook', c.facebook, AD, r.cur).then((rows) => ({ rows: top(rows, 'spend', 60) })).catch((e) => { console.error(`[meta ads] ${e.message}`); return { error: e.message, rows: [] }; });
  const [cur, prev, daily, campaigns, leads, ads] = await Promise.all([
    windsor('facebook', c.facebook, T, r.cur),
    windsor('facebook', c.facebook, T, r.prev),
    windsor('facebook', c.facebook, ['date', 'spend'], r.cur),
    windsor('facebook', c.facebook, ['campaign', ...T, 'account_currency'], r.cur),
    loadLeads(c, r),
    adsLoad,
  ]);
  const tot = (rows) => { const t = first(rows); return { spend: n(t.spend), impressions: n(t.impressions), reach: n(t.reach), linkClicks: n(t.link_clicks), leads: n(t.actions_lead) }; };
  return { cur: tot(cur), prev: tot(prev), daily: byDate(daily), campaigns: top(campaigns, 'spend', 30), currency: first(campaigns).account_currency || '', leads, ads };
}

const LOADERS = { ga4: loadGa4, gsc: loadGsc, ads: loadAds, meta: loadMeta };
// A failure in one source must not take the page down.
async function safe(name, c, r) {
  const clock = { oldest: Infinity };
  return fetchClock.run(clock, async () => {
    try { return { ok: true, data: await LOADERS[name](c, r), at: Number.isFinite(clock.oldest) ? clock.oldest : Date.now() }; } catch (e) { console.error(`[${name}] ${e.message}`); return { ok: false, error: e.message, at: Date.now() }; }
  });
}

// ---------- rendering ----------

const dec = (v, d = 1) => n(v).toLocaleString('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d });
const pct = (v, d = 1) => `${dec(n(v) * 100, d)}%`;
const money = (v, cur) => `${cur ? `${esc(cur)} ` : ''}${dec(v, 2)}`;
const ratio = (a, b) => (n(b) ? n(a) / n(b) : 0);

function delta(cur, prev, { lowerIsBetter = false, points = false } = {}) {
  if (!n(prev)) return '<p class="delta">No earlier data to compare</p>';
  const diff = n(cur) - n(prev);
  if (Math.abs(diff) < 1e-9) return '<p class="delta"><b>No change</b> vs previous period</p>';
  const arrow = diff > 0 ? '▲' : '▼';
  const size = points ? `${dec(Math.abs(diff))}` : `${dec(Math.abs(diff / n(prev)) * 100)}%`;
  const word = lowerIsBetter ? (diff < 0 ? 'better' : 'worse') : '';
  return `<p class="delta"><b>${arrow} ${size}</b>${word ? ` ${word}` : ''} vs previous period</p>`;
}
const tile = (label, value, d = '') => `<div class="card"><p class="label">${esc(label)}</p><div class="big">${value}</div>${d}</div>`;

function chart(rows, key, label, fmt = num) {
  if (rows.length < 2) return '<p class="empty">Not enough days to draw a chart.</p>';
  const W = 720, H = 200, L = 8, R = 8, T = 22, B = 24;
  const vals = rows.map((r) => n(r[key]));
  const max = Math.max(...vals, 1);
  const x = (i) => L + (i * (W - L - R)) / (rows.length - 1);
  const y = (v) => T + (1 - v / max) * (H - T - B);
  const pts = vals.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`);
  const data = rows.map((r, i) => ({ x: Number(x(i).toFixed(1)), y: Number(y(vals[i]).toFixed(1)), d: fmtDay(r.date), v: String(fmt(vals[i])) }));
  return `<div class="chartbox" data-label="${esc(label)}" data-pts="${esc(JSON.stringify(data))}"><svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label)} per day, highest ${esc(fmt(max))}">
    <line class="grid" x1="${L}" x2="${W - R}" y1="${y(max)}" y2="${y(max)}"/><line class="grid" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/>
    <polygon class="area" points="${L},${H - B} ${pts.join(' ')} ${W - R},${H - B}"/>
    <polyline class="line" points="${pts.join(' ')}"/>
    <text x="${L}" y="14">Highest day: ${esc(fmt(max))}</text>
    <text x="${L}" y="${H - 6}">${esc(fmtDay(rows[0].date))}</text><text x="${W - R}" y="${H - 6}" text-anchor="end">${esc(fmtDay(rows[rows.length - 1].date))}</text>
    <g class="probe" visibility="hidden"><line class="probe-line" y1="${T}" y2="${H - B}"/><circle class="probe-dot" r="5"/></g></svg><div class="tip" role="status" hidden></div></div>`;
}

function table(head, rows, empty = 'Nothing in this period.') {
  if (!rows.length) return `<p class="empty">${esc(empty)}</p>`;
  return `<div class="scroll"><table><thead><tr>${head.map(([h, right]) => `<th${right ? ' class="r"' : ''}>${esc(h)}</th>`).join('')}</tr></thead><tbody>${rows.map((cells) => `<tr>${cells.map((cell, i) => `<td class="${head[i][1] ? 'r' : 'page'}">${cell}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
}
const failed = (title, res) => `<div class="card"><h2>${esc(title)}</h2><p class="error" role="alert">Couldn't load this data: ${esc(res.error)}.</p><p class="note">The rest of the page is unaffected. Try again in a minute.</p></div>`;

const NAV = [['/', 'Overview'], ['/ga4', 'GA4'], ['/search-console', 'Search Console'], ['/google-ads', 'Google Ads'], ['/meta-ads', 'Meta Ads'], ['/rankings', 'Keyword rankings'], ['/chatgpt', 'ChatGPT prompts'], ['/competitor-ads', 'Competitor ads'], ['/visitors', 'Website visitors'], ['/productization', 'Productization Ideas'], ['/youtube-partners', 'YouTube Partners'], ['/keyword-map', 'Keyword Map']];
const toggle = (id, label, extra = '') => `<label class="switch"><input type="checkbox" role="switch" data-toggle="${id}"${extra}><span class="switch-track" aria-hidden="true"><span class="switch-water"></span><span class="switch-bubble"></span></span><span>${esc(label)}</span></label>`;
const navHtml = (path, days) => `<nav class="nav main" aria-label="Reports">${NAV.map(([href, label]) => `<a class="pill${href === path ? ' on' : ''}" href="${href}?days=${days}"${href === path ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav>`;
// "Last updated" line. Set just before a page is built, used once by that page.
let STAMP = '';
const fmtFull = (t) => new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Dubai' });
function nextMonthly() {
  const d = new Date(Date.now() + 4 * 3600 * 1000);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1)).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}
function setStamp(at, kind) {
  const when = at ? `<time datetime="${new Date(at).toISOString()}">${esc(fmtFull(at))}</time> Dubai time` : 'not yet';
  const how = kind === 'monthly' ? ` · Updates automatically on the 1st of each month · Next update ${esc(nextMonthly())}` : kind === 'live' ? ' · Live: fetched when this page loaded' : ' · Refreshes whenever the report is opened, at most every 30 minutes';
  STAMP = `<p class="stamp"><span class="dot" aria-hidden="true"></span>Last updated ${when}${how}</p>`;
}
const takeStamp = () => { const x = STAMP; STAMP = ''; return x; };
const brandHtml = `<div class="brand">${logo}<div class="tools"><p class="byline">By Salman Kureishi &amp; Dareen Fuqaha · For internal use only</p>${toggle('calm', 'Calm mode')}<form method="post" action="/logout"><button class="pill" type="submit">Sign out</button></form></div></div>`;
// Shown at once while the numbers load, then swapped for the real page
function skeleton(path, days) {
  const bar = (w, h = 14) => `<div class="sk" style="width:${w};height:${h}px"></div>`;
  const tiles = Array.from({ length: 5 }, () => `<div class="card">${bar('55%', 12)}<div style="height:10px"></div>${bar('70%', 28)}<div style="height:10px"></div>${bar('85%', 12)}</div>`).join('');
  const rows = Array.from({ length: 6 }, (_, i) => bar(`${92 - i * 7}%`)).join('<div style="height:14px"></div>');
  return `<div class="wrap" id="sk" aria-hidden="true">${brandHtml}<div>${bar('280px', 28)}<div style="height:10px"></div>${bar('min(520px, 80%)')}</div>${navHtml(path, days)}
    <div class="tiles">${tiles}</div><div class="card">${bar('180px', 16)}<div style="height:18px"></div><div class="sk" style="width:100%;height:180px"></div></div><div class="card">${bar('160px', 16)}<div style="height:18px"></div>${rows}</div></div>`;
}
// Send the frame straight away and the content when the data arrives
async function streamPage(res, path, days, title, build) {
  const frame = page(title, '\u0000');
  const [head, tail] = frame.split('\u0000');
  res.writeHead(200, { ...HEADERS, 'x-accel-buffering': 'no' });
  res.write(`${head}${skeleton(path, days)}<p class="wait" id="skmsg" role="status">Loading the latest numbers…</p>`);
  let html;
  try { html = await build(); } catch (e) { console.error(e && e.message); html = page('Something went wrong', '<div class="wrap"><div class="card"><h1>Something went wrong</h1><p class="lede">Please try again in a minute.</p></div></div>'); }
  const inner = html.slice(html.indexOf('<body>') + 6, html.lastIndexOf('</body>'));
  res.end(`<style>#sk,#skmsg{display:none}</style>${inner}${tail}`);
}

function shell(path, days, client, title, lede, body, monthly) {
  const r = ranges(days);
  const intro = monthly ? `${esc(client.name)} · ${lede}` : `${esc(client.name)} · ${esc(fmtDay(r.cur[0]))} to ${esc(fmtDay(r.cur[1]))}, compared with the ${days} days before. ${lede}`;
  const tools = monthly ? '' : `<div class="tools periods">${PERIODS.map((p) => `<a class="pill${p === days ? ' on' : ''}" href="${path}?days=${p}"${p === days ? ' aria-current="true"' : ''}>${p} days</a>`).join('')}</div>`;
  return page(`${title} · ${client.name}`, `<div class="wrap">
    ${brandHtml}
    <div class="top"><div><h1>${esc(title)}</h1><p class="lede">${intro}</p>${takeStamp()}</div>${tools}</div>
    ${navHtml(path, days)}
    ${body}</div>`);
}

function ga4Tiles(d) {
  return `<div class="tiles">${tile('Sessions', num(d.cur.sessions), delta(d.cur.sessions, d.prev.sessions))}${tile('Users', num(d.cur.users), delta(d.cur.users, d.prev.users))}${tile('Engagement rate', pct(ratio(d.cur.engaged, d.cur.sessions)), delta(ratio(d.cur.engaged, d.cur.sessions) * 100, ratio(d.prev.engaged, d.prev.sessions) * 100, { points: true }))}${tile('Page views', num(d.cur.views), delta(d.cur.views, d.prev.views))}${tile('Key events', num(d.cur.keyEvents), delta(d.cur.keyEvents, d.prev.keyEvents))}</div>`;
}
function gscTiles(d) {
  return `<div class="tiles">${tile('Clicks', num(d.cur.clicks), delta(d.cur.clicks, d.prev.clicks))}${tile('Impressions', num(d.cur.impressions), delta(d.cur.impressions, d.prev.impressions))}${tile('Click-through rate', pct(d.cur.ctr, 2), delta(d.cur.ctr * 100, d.prev.ctr * 100, { points: true }))}${tile('Average position', dec(d.cur.position), delta(d.cur.position, d.prev.position, { lowerIsBetter: true, points: true }))}</div>`;
}
function adsTiles(d) {
  const cpl = (t) => ratio(t.spend, t.conversions);
  return `<div class="tiles">${tile('Spend', money(d.cur.spend, d.currency), delta(d.cur.spend, d.prev.spend))}${tile('Clicks', num(d.cur.clicks), delta(d.cur.clicks, d.prev.clicks))}${tile('Cost per click', money(ratio(d.cur.spend, d.cur.clicks), d.currency), delta(ratio(d.cur.spend, d.cur.clicks), ratio(d.prev.spend, d.prev.clicks), { lowerIsBetter: true }))}${tile('Conversions', dec(d.cur.conversions, 0), delta(d.cur.conversions, d.prev.conversions))}${tile('Cost per conversion', d.cur.conversions ? money(cpl(d.cur), d.currency) : '—', d.cur.conversions ? delta(cpl(d.cur), cpl(d.prev), { lowerIsBetter: true }) : '')}</div>`;
}
function metaTiles(d) {
  const cpl = (t) => ratio(t.spend, t.leads);
  return `<div class="tiles">${tile('Spend', money(d.cur.spend, d.currency), delta(d.cur.spend, d.prev.spend))}${tile('Reach', num(d.cur.reach), delta(d.cur.reach, d.prev.reach))}${tile('Link clicks', num(d.cur.linkClicks), delta(d.cur.linkClicks, d.prev.linkClicks))}${tile('Leads', num(d.cur.leads), delta(d.cur.leads, d.prev.leads))}${tile('Cost per lead', d.cur.leads ? money(cpl(d.cur), d.currency) : '—', d.cur.leads ? delta(cpl(d.cur), cpl(d.prev), { lowerIsBetter: true }) : '')}</div>`;
}

function overviewPage(days, client, res) {
  const head = (title, href, extra = '') => `<div class="src"><h2>${esc(title)}</h2><a href="${href}?days=${days}">Full report</a></div>${extra ? `<p class="note">${extra}</p>` : ''}`;
  const block = (title, href, r, tiles) => (r.ok ? `<section>${head(title, href)}${tiles(r.data)}</section>` : failed(title, r));
  const checked = (at) => (at ? `Last checked ${esc(fmtFull(at))} Dubai time. Updates on the 1st of each month.` : 'The first monthly check has not finished yet.');

  // Google's AI answers, from Search Console
  let genAi = '';
  if (res.gsc.ok && res.gsc.data.genAi && (res.gsc.data.genAi.cur.impressions || res.gsc.data.genAi.cur.clicks)) {
    const g = res.gsc.data.genAi; const cmp = (x, y) => (g.hasPrev ? delta(x, y) : '');
    genAi = `<section>${head('Google AI answers (AI Overviews and AI Mode)', '/search-console')}<div class="tiles">${tile('AI impressions', num(g.cur.impressions), cmp(g.cur.impressions, g.prev.impressions))}${tile('AI clicks', num(g.cur.clicks), cmp(g.cur.clicks, g.prev.clicks))}${tile('Share of all impressions', res.gsc.data.cur.impressions ? pct(g.cur.impressions / res.gsc.data.cur.impressions, 0) : '—')}${tile('Pages shown in AI answers', num(g.pages.length >= 20 ? 20 : g.pages.length) + (g.pages.length >= 20 ? '+' : ''))}</div></section>`;
  }

  // Lead funnel from GA4 events
  let funnel = '';
  if (res.ga4.ok && res.ga4.data.events) {
    const ev = res.ga4.data.events; const get = (re) => ev.rows.filter((e) => re.test(e.event_name)).reduce((x, e) => x + n(e.event_count), 0);
    const started = get(/^form_start$/i); const leads = get(/^generate_lead$/i); const downloads = get(/download/i);
    if (started || leads || downloads) funnel = `<section>${head('Website leads and actions', '/ga4')}<div class="tiles">${tile('Forms started', num(started))}${tile('Leads generated', num(leads), started ? `<p class="delta"><b>${pct(leads / started, 0)}</b> of forms started</p>` : '')}${tile('Key events', num(res.ga4.data.cur.keyEvents), delta(res.ga4.data.cur.keyEvents, res.ga4.data.prev.keyEvents))}${tile('Downloads', num(downloads))}</div></section>`;
  }

  // Monthly checks
  let seo = '';
  if (res.seo && res.seo.ok) {
    const d = res.seo.data;
    const ranks = (d.rankings || []).filter((k) => k.checked);
    const within = (x) => ranks.filter((k) => k.position != null && k.position <= x).length;
    const mapPack = (d.rank_features || []).filter((f) => f.feature === 'local_pack').reduce((x, f) => ({ k: x.k + n(f.keywords), w: x.w + n(f.with_site) }), { k: 0, w: 0 });
    seo += `<section>${head('Keyword rankings', '/rankings', checked(d.rank_checked_at))}<div class="tiles">${tile('Keywords tracked', num((d.rankings || []).length))}${tile('In the top 3', num(within(3)))}${tile('In the top 10', num(within(10)))}${tile('In the top 30', num(within(30)))}${mapPack.k ? tile('In the map pack', `${num(mapPack.w)} of ${num(mapPack.k)}`) : ''}</div></section>`;
    const done = (d.prompts || []).filter((p) => p.status === 'done');
    const named = done.filter((p) => p.mentioned);
    const counts = new Map();
    for (const p of done) { const seen = new Set(); for (const raw of p.brands || []) { const k = brandKey(raw); if (k && !seen.has(k)) { seen.add(k); counts.set(k, (counts.get(k) || 0) + 1); } } }
    const order = [...counts.entries()].sort((x, y) => y[1] - x[1]);
    const place = order.findIndex(([k]) => isOurBrand(k));
    const rival = order.find(([k]) => !isOurBrand(k));
    const rivalName = rival ? brandLabel(((done.flatMap((p) => p.brands || [])).find((raw) => brandKey(raw) === rival[0])) || rival[0]) : '';
    seo += `<section>${head('ChatGPT prompts', '/chatgpt', checked(d.prompt_checked_at))}<div class="tiles">${tile('Prompts checked', num(done.length))}${tile('Mentioned in', done.length ? `${num(named.length)} of ${num(done.length)}` : '—')}${tile('Site cited as a source', done.length ? num(done.filter((p) => p.cited).length) : '—')}${tile('Rank among companies named', place >= 0 ? `#${place + 1}` : '—')}${rival ? tile('Most-named competitor', esc(rivalName), `<p class="delta"><b>${num(rival[1])}</b> prompts</p>`) : ''}</div></section>`;
    const comp = (d.competitor_ads || []).filter((c) => client.competitors.includes(c.domain));
    if (comp.length) seo += `<section>${head('Competitor ads on Google', '/competitor-ads', checked(d.ads_checked_at))}<div class="tiles">${comp.sort((x, y) => y.total - x.total).map((c) => tile(c.domain, num(c.total), `<p class="delta">${c.total ? 'ads found' : 'no Google ads found'}</p>`)).join('')}</div></section>`;
  } else if (res.seo) { seo = failed('Keyword rankings, ChatGPT prompts and competitor ads', res.seo); }

  // Website visitors by company
  let visitors = '';
  if (res.visitors && res.visitors.ok) {
    const v = res.visitors.data.summary || {};
    visitors = `<section>${head('Website visitors by company', '/visitors', `Last ${res.visitors.days} days, from the site's own visitor tracking.`)}<div class="tiles">${tile('Organisations identified', num(v.companies))}${tile('Hot leads', num(v.hot))}${tile('Visitors', num(v.visitors))}${tile('Returning visitors', num(v.returning_visitors))}${tile('Key actions', num(v.actions))}${tile('Share of visits identified', v.match_pct != null ? `${Math.round(Number(v.match_pct))}%` : '—')}</div></section>`;
  } else if (res.visitors) { visitors = failed('Website visitors by company', res.visitors); }

  const body = `${block('Website (GA4)', '/ga4', res.ga4, ga4Tiles)}
    ${res.ga4.ok ? `<div class="card"><h2>Sessions per day</h2>${chart(res.ga4.data.daily, 'sessions', 'Sessions')}</div>` : ''}
    ${funnel}
    ${block('Organic search (Search Console)', '/search-console', res.gsc, gscTiles)}
    ${genAi}
    ${block('Google Ads', '/google-ads', res.ads, adsTiles)}
    ${block('Meta Ads', '/meta-ads', res.meta, metaTiles)}
    ${seo}
    ${visitors}`;
  return shell('/', days, client, 'Marketing overview', 'One summary of every tab; open any section for the detail.', body);
}

// Events GA4 records by itself on every site; they say little about intent
const AUTO_EVENTS = new Set(['session_start', 'page_view', 'first_visit', 'user_engagement', 'scroll']);
const eventLabel = (name) => (/[A-Z ]/.test(name) ? name : name.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()));
function changeCell(cur, prev, hasPrev) {
  if (!hasPrev) return '<span class="dim">—</span>';
  if (!n(prev)) return n(cur) ? '<span class="move up">New</span>' : '<span class="dim">—</span>';
  const d = (n(cur) - n(prev)) / n(prev);
  if (Math.abs(d) < 0.005) return '<span class="dim">No change</span>';
  return `<span class="move ${d > 0 ? 'up' : 'down'}">${d > 0 ? '▲' : '▼'} ${dec(Math.abs(d) * 100, 0)}%</span>`;
}
function ga4Events(d) {
  const ev = d.events;
  if (!ev) return '<div class="card"><h2>Key events and events</h2><p class="error" role="alert">Couldn\'t load the event data. The rest of the page is unaffected.</p></div>';
  const prevOf = (e, k) => n((ev.prev.get(e.event_name) || {})[k]);
  const keys = ev.rows.filter((e) => n(e.conversions) > 0).sort((a, b) => n(b.conversions) - n(a.conversions));
  const keyNames = new Set(keys.map((e) => e.event_name));
  const sessions = d.cur.sessions;
  const keyCard = `<div class="card"><h2>Key events</h2><p class="note">The actions marked as key events in GA4. Rate is key events per 100 sessions.</p>${table(
    [['Key event'], ['Count', 1], ['Users', 1], ['Rate', 1], ['Change', 1]],
    keys.map((e) => [esc(eventLabel(e.event_name)), num(e.conversions), num(e.totalusers), sessions ? pct(n(e.conversions) / sessions, 2) : '—', changeCell(e.conversions, prevOf(e, 'conversions'), ev.hasPrev)]),
    'No key events were recorded in this period. Check which events are marked as key events in GA4.')}</div>`;
  const byChannel = top(ev.keyChannels.filter((x) => keyNames.has(x.event_name) && n(x.conversions) > 0), 'conversions', 20);
  const channelCard = byChannel.length ? `<div class="card"><h2>Key events by channel</h2><p class="note">Which traffic sources produced them.</p>${table(
    [['Channel'], ['Key event'], ['Count', 1]],
    byChannel.map((x) => [esc(x.session_default_channel_group || '(not set)'), esc(eventLabel(x.event_name)), num(x.conversions)]))}</div>` : '';
  const others = ev.rows.filter((e) => !AUTO_EVENTS.has(e.event_name));
  // Pages where the intent events happen
  const intent = (name) => keyNames.has(name) || /lead|form|submit|download|contact|click_to|whatsapp|call|book|quote|signup|sign_up/i.test(name);
  const where = top(ev.pages.filter((x) => intent(x.event_name) && !/abandon|start|rage/i.test(x.event_name) && n(x.event_count) > 0), 'event_count', 20);
  const whereCard = where.length ? `<div class="card"><h2>Where leads and downloads happen</h2><p class="note">The pages on which form submissions, leads, downloads and contact clicks were recorded.</p>${table(
    [['Page'], ['Event'], ['Count', 1]],
    where.map((x) => [esc(x.page_path || '(not set)'), esc(eventLabel(x.event_name)), num(x.event_count)]))}</div>` : '';
  const get = (re) => ev.rows.filter((e) => re.test(e.event_name)).reduce((a, e) => a + n(e.event_count), 0);
  const started = get(/^form_start$/i); const abandoned = get(/^form_abandon$/i); const leads = get(/^generate_lead$/i);
  const funnel = started ? `<div class="tiles">${tile('Forms started', num(started))}${tile('Forms abandoned', num(abandoned), started ? `<p class="delta"><b>${pct(abandoned / started, 0)}</b> of forms started</p>` : '')}${tile('Leads generated', num(leads), started ? `<p class="delta"><b>${pct(leads / started, 0)}</b> of forms started</p>` : '')}${tile('Key events', num(d.cur.keyEvents), delta(d.cur.keyEvents, d.prev.keyEvents))}</div>` : '';
  const allCard = `<div class="card"><h2>All tracked events</h2><p class="note">Everything the site sends to GA4, apart from the five events GA4 records by itself on every site.</p>${table(
    [['Event'], ['Count', 1], ['Users', 1], ['Change', 1]],
    others.map((e) => [`${esc(eventLabel(e.event_name))}${keyNames.has(e.event_name) ? ' <span class="tag">Key event</span>' : ''}`, num(e.event_count), num(e.totalusers), changeCell(e.event_count, prevOf(e, 'event_count'), ev.hasPrev)]),
    'No custom events in this period.')}</div>`;
  return `<section><div class="src"><h2>Key events and events</h2></div>${funnel}</section><div class="two">${keyCard}${channelCard}</div><div class="two">${whereCard}${allCard}</div>`;
}

function ga4Page(days, client, r) {
  if (!r.ok) return shell('/ga4', days, client, 'Website (GA4)', '', failed('GA4', r));
  const d = r.data;
  const body = `${ga4Tiles(d)}
    <div class="card"><h2>Sessions per day</h2>${chart(d.daily, 'sessions', 'Sessions')}</div>
    ${ga4Events(d)}
    <div class="card"><h2>Channels</h2><p class="note">Where sessions came from. Key events are the actions marked as important in GA4.</p>${table([['Channel'], ['Sessions', 1], ['Engagement rate', 1], ['Key events', 1]], d.channels.map((c) => [esc(c.session_default_channel_group || '(not set)'), num(c.sessions), pct(ratio(c.engaged_sessions, c.sessions)), num(c.conversions)]))}</div>
    <div class="two"><div class="card"><h2>Most viewed pages</h2>${table([['Page'], ['Views', 1]], d.pages.map((p) => [esc(p.page_path), num(p.screen_page_views)]))}</div>
    <div class="card"><h2>Landing pages</h2><p class="note">The first page of each session.</p>${table([['Page'], ['Sessions', 1], ['Engagement', 1], ['Key events', 1]], d.landing.map((p) => [esc(p.landing_page || '(not set)'), num(p.sessions), pct(ratio(p.engaged_sessions, p.sessions)), num(p.conversions)]))}</div></div>`;
  return shell('/ga4', days, client, 'Website (GA4)', '', body);
}

function gscGenAi(d) {
  const g = d.genAi;
  const title = '<div class="src"><h2>Generative AI: AI Overviews and AI Mode</h2></div>';
  if (!g) return `<section>${title}<div class="card"><p class="error" role="alert">Couldn't load the generative AI data. The rest of the page is unaffected.</p></div></section>`;
  if (!g.cur.impressions && !g.cur.clicks) return `<section>${title}<div class="card"><p class="empty">Google reported no appearances in its AI features for this period.</p></div></section>`;
  const ctr = (t) => ratio(t.clicks, t.impressions);
  const cmp = (a, b, o) => (g.hasPrev ? delta(a, b, o) : '');
  const page = (u) => esc(decodeSafe(String(u || '').replace(/^https?:\/\/[^/]+/, '') || '/'));
  return `<section>${title}
    <p class="note">How often Google showed your pages inside AI Overviews and AI Mode, from Search Console's generative AI report. These appearances are also counted in the totals above. Google gives this by page, country and date only, not by search term.</p>
    <div class="tiles">${tile('AI impressions', num(g.cur.impressions), cmp(g.cur.impressions, g.prev.impressions))}${tile('AI clicks', num(g.cur.clicks), cmp(g.cur.clicks, g.prev.clicks))}${tile('AI click-through rate', pct(ctr(g.cur), 2), cmp(ctr(g.cur) * 100, ctr(g.prev) * 100, { points: true }))}${tile('Share of all impressions', d.cur.impressions ? pct(g.cur.impressions / d.cur.impressions, 0) : '—')}</div>
    <div class="card"><h2>AI impressions per day</h2>${chart(g.daily, 'gen_ai_impressions', 'AI impressions')}</div>
    <div class="two"><div class="card"><h2>Pages shown in AI answers</h2>${table([['Page'], ['AI impressions', 1], ['AI clicks', 1], ['CTR', 1]], g.pages.map((p) => [page(p.page), num(p.gen_ai_impressions), num(p.gen_ai_clicks), pct(ratio(p.gen_ai_clicks, p.gen_ai_impressions), 2)]))}</div>
    <div class="card"><h2>Countries</h2>${table([['Country'], ['AI impressions', 1], ['AI clicks', 1]], g.countries.map((c) => [esc(String(c.country || '').toUpperCase()), num(c.gen_ai_impressions), num(c.gen_ai_clicks)]))}</div></div></section>`;
}
const decodeSafe = (v) => { try { return decodeURI(v); } catch { return v; } };

function gscPage(days, client, r) {
  const lede = 'Search Console data arrives two to three days late, so the latest days can be missing.';
  if (!r.ok) return shell('/search-console', days, client, 'Organic search', lede, failed('Search Console', r));
  const d = r.data;
  const qRow = (q) => [esc(q.query), num(q.clicks), num(q.impressions), pct(q.ctr, 2), dec(q.position)];
  const body = `${gscTiles(d)}
    <div class="card"><h2>Clicks per day</h2>${chart(d.daily, 'clicks', 'Clicks')}</div>
    ${gscGenAi(d)}
    <div class="card"><h2>Top searches</h2>${table([['Search'], ['Clicks', 1], ['Impressions', 1], ['CTR', 1], ['Position', 1]], d.queries.map(qRow))}</div>
    <div class="card"><h2>Closest to page one wins</h2><p class="note">Searches where the site already ranks between positions 4 and 20, ordered by how often they are shown. Small ranking gains here bring the most extra clicks.</p>${table([['Search'], ['Clicks', 1], ['Impressions', 1], ['CTR', 1], ['Position', 1]], d.opportunities.map(qRow))}</div>
    <div class="two"><div class="card"><h2>Top pages</h2>${table([['Page'], ['Clicks', 1], ['Impressions', 1], ['Position', 1]], d.pages.map((p) => [esc(String(p.page || '').replace(/^https?:\/\/[^/]+/, '') || '/'), num(p.clicks), num(p.impressions), dec(p.position)]))}</div>
    <div class="card"><h2>Countries</h2>${table([['Country'], ['Clicks', 1], ['Impressions', 1]], d.countries.map((c) => [esc(String(c.country || '').toUpperCase()), num(c.clicks), num(c.impressions)]))}</div></div>`;
  return shell('/search-console', days, client, 'Organic search', lede, body);
}

// Google returns headlines and descriptions as a list written out as text
function textList(v) {
  if (Array.isArray(v)) return v.map((x) => plain(typeof x === 'string' ? x : x && x.text)).filter(Boolean);
  try { const j = JSON.parse(String(v || '[]')); return Array.isArray(j) ? j.map((x) => plain(typeof x === 'string' ? x : x && x.text)).filter(Boolean) : []; } catch { return []; }
}
const GAD_STATUS = { ENABLED: 'Active', PAUSED: 'Paused', REMOVED: 'Removed' };
const GAD_TYPE = { RESPONSIVE_SEARCH_AD: 'Responsive search ad', EXPANDED_TEXT_AD: 'Text ad', RESPONSIVE_DISPLAY_AD: 'Responsive display ad', VIDEO_AD: 'Video ad', IMAGE_AD: 'Image ad', DEMAND_GEN_MULTI_ASSET_AD: 'Demand Gen ad' };
const STRENGTH = { EXCELLENT: 'Excellent', GOOD: 'Good', AVERAGE: 'Average', POOR: 'Poor', PENDING: 'Pending', NO_ADS: 'No ads' };
function googleAdsCard(d) {
  const ads = d.ads || { rows: [] };
  if (ads.error) return `<div class="card"><h2>Ads</h2><p class="error" role="alert">Couldn't load the ads: ${esc(ads.error)}.</p></div>`;
  if (!ads.rows.length) return '<div class="card"><h2>Ads</h2><p class="empty">No ads delivered in this period.</p></div>';
  const stat = (label, value) => `<div><dt>${label}</dt><dd>${value}</dd></div>`;
  const cards = ads.rows.map((a) => {
    const heads = textList(a.ad_group_ad_ad_responsive_search_ad_headlines);
    const descs = textList(a.ad_group_ad_ad_responsive_search_ad_descriptions);
    const url = safeHttps(textList(a.ad_group_ad_ad_final_urls)[0]);
    const active = a.ad_group_ad_status === 'ENABLED';
    const strength = STRENGTH[a.ad_group_ad_ad_strength];
    return `<article class="ad" data-active="${active ? 1 : 0}">
      <h3>${esc(plain(a.ad_group_name) || 'Ad')}</h3>
      <p class="sub">${esc(plain(a.campaign))}</p>
      <p class="sub"><span class="score ${active ? 'warm' : 'cold'}">${esc(GAD_STATUS[a.ad_group_ad_status] || plain(a.ad_group_ad_status || ''))}</span> ${esc(GAD_TYPE[a.ad_group_ad_ad_type] || '')}${strength ? ` · Ad strength: ${esc(strength)}` : ''}</p>
      ${heads.length ? `<div class="serp"><p class="serp-url">${esc(url ? url.replace(/^https:\/\//, '').replace(/\/$/, '') : 'Ad')}</p><p class="serp-title">${esc(heads.slice(0, 3).join(' | '))}</p><p class="serp-desc">${esc(descs.slice(0, 2).join(' '))}</p></div>
      <details class="more"><summary>All ${num(heads.length)} headlines and ${num(descs.length)} descriptions</summary><ol>${heads.map((h) => `<li>${esc(h)}</li>`).join('')}</ol><ol>${descs.map((h) => `<li>${esc(h)}</li>`).join('')}</ol></details>` : '<p class="dim">No ad text available for this ad type.</p>'}
      ${url ? `<p class="sub">Landing page: <a href="${esc(url)}" rel="noopener noreferrer" target="_blank">${esc(decodeSafe(new URL(url).pathname))}</a></p>` : ''}
      <dl class="adstats">${stat('Spend', money(a.spend, d.currency))}${stat('Impressions', num(a.impressions))}${stat('Clicks', num(a.clicks))}${stat('Click rate', pct(ratio(a.clicks, a.impressions), 2))}${stat('Cost per click', n(a.clicks) ? money(ratio(a.spend, a.clicks), d.currency) : '—')}${stat('Conversions', dec(a.conversions, 0))}${stat('Cost per conversion', n(a.conversions) ? money(ratio(a.spend, a.conversions), d.currency) : '—')}</dl>
    </article>`;
  }).join('');
  return `<section><div class="src"><h2>Ads</h2>${toggle('active-ads', 'Active ads only')}</div><p class="note">${num(ads.rows.length)} ads that delivered in this period, highest spend first. Google mixes the headlines and descriptions, so the preview shows one possible combination.</p><div class="ads">${cards}</div></section>`;
}
const safeHttps = (v) => { try { const u = new URL(String(v || '')); return u.protocol === 'https:' ? u.href : ''; } catch { return ''; } };

function adsPage(days, client, r) {
  if (!r.ok) return shell('/google-ads', days, client, 'Google Ads', '', failed('Google Ads', r));
  const d = r.data;
  const body = `${adsTiles(d)}
    <div class="card"><h2>Spend per day</h2>${chart(d.daily, 'spend', 'Spend', (v) => `${d.currency} ${dec(v, 2)}`)}</div>
    <div class="card"><h2>Campaigns</h2>${table([['Campaign'], ['Spend', 1], ['Impressions', 1], ['Clicks', 1], ['CTR', 1], ['Cost per click', 1], ['Conversions', 1], ['Cost per conversion', 1]], d.campaigns.map((c) => [esc(plain(c.campaign)), money(c.spend, d.currency), num(c.impressions), num(c.clicks), pct(ratio(c.clicks, c.impressions), 2), n(c.clicks) ? money(ratio(c.spend, c.clicks), d.currency) : '—', dec(c.conversions, 0), n(c.conversions) ? money(ratio(c.spend, c.conversions), d.currency) : '—']), 'No campaigns ran in this period.')}</div>
    ${googleAdsCard(d)}`;
  return shell('/google-ads', days, client, 'Google Ads', '', body);
}

// Windsor can return text with HTML entities already applied
const plain = (v) => String(v ?? '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'");
const AD_STATUS = { ACTIVE: 'Active', PAUSED: 'Paused', CAMPAIGN_PAUSED: 'Campaign paused', ADSET_PAUSED: 'Ad set paused', ARCHIVED: 'Archived', DELETED: 'Deleted', WITH_ISSUES: 'With issues', DISAPPROVED: 'Disapproved', PENDING_REVIEW: 'In review', IN_PROCESS: 'Processing' };
const AD_TYPE = { VIDEO: 'Video', SHARE: 'Link or image', PHOTO: 'Image', STATUS: 'Post' };
function safeUrl(v, hosts) {
  try { const u = new URL(plain(v)); return u.protocol === 'https:' && hosts.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`)) ? u.href : ''; } catch { return ''; }
}
function adsCard(d) {
  const ads = d.ads || { rows: [] };
  if (ads.error) return `<div class="card"><h2>Ads and creative</h2><p class="error" role="alert">Couldn't load the ads: ${esc(ads.error)}.</p></div>`;
  if (!ads.rows.length) return '<div class="card"><h2>Ads and creative</h2><p class="empty">No ads delivered in this period.</p></div>';
  const stat = (label, value) => `<div><dt>${label}</dt><dd>${value}</dd></div>`;
  const cards = ads.rows.map((a) => {
    const img = safeUrl(a.thumbnail_url, ['fbcdn.net']);
    const link = safeUrl(a.ad_preview_shareable_link, ['fb.me', 'facebook.com']);
    const status = AD_STATUS[a.effective_status] || plain(a.effective_status || '');
    const text = plain(a.body).trim();
    const headline = plain(a.title).trim();
    return `<article class="ad" data-active="${a.effective_status === 'ACTIVE' ? 1 : 0}">
      <div class="ad-top">${img ? `<img src="${esc(img)}" alt="" loading="lazy" width="96" height="96">` : '<div class="ad-noimg">No preview</div>'}
        <div><h3>${esc(plain(a.ad_name))}</h3>
          <p class="sub">${esc(plain(a.campaign))} · ${esc(plain(a.adset_name))}</p>
          <p class="sub"><span class="score ${a.effective_status === 'ACTIVE' ? 'warm' : 'cold'}">${esc(status)}</span> ${esc(AD_TYPE[a.object_type] || '')}${link ? ` · <a href="${esc(link)}" rel="noopener noreferrer" target="_blank">Preview the ad</a>` : ''}</p></div></div>
      ${text ? `<p class="label">Primary text</p><p class="adtext" dir="auto">${esc(text)}</p>` : '<p class="label">Primary text</p><p class="dim">None</p>'}
      ${headline ? `<p class="label">Headline</p><p class="adtext" dir="auto">${esc(headline)}</p>` : ''}
      <dl class="adstats">${stat('Spend', money(a.spend, d.currency))}${stat('Impressions', num(a.impressions))}${stat('Reach', num(a.reach))}${stat('Link clicks', num(a.link_clicks))}${stat('Click rate', pct(ratio(a.link_clicks, a.impressions), 2))}${stat('Leads', num(a.actions_lead))}${stat('Cost per lead', n(a.actions_lead) ? money(ratio(a.spend, a.actions_lead), d.currency) : '—')}</dl>
    </article>`;
  }).join('');
  return `<section><div class="src"><h2>Ads and creative</h2>${toggle('active-ads', 'Active ads only')}</div><p class="note">${num(ads.rows.length)} ads that delivered in this period, highest spend first. Thumbnails come from Meta and show the first frame for videos.</p><div class="ads">${cards}</div></section>`;
}

function fmtStamp(v) {
  const d = new Date(v);
  if (!v || Number.isNaN(d.getTime())) return esc(v || '');
  return esc(d.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Dubai' }));
}
function leadCell(id, v) {
  const t = String(v ?? '').trim();
  if (!t) return '<span class="dim">—</span>';
  if (/email/.test(id) && /^[^\s@]+@[^\s@]+$/.test(t)) return `<a href="mailto:${esc(t)}">${esc(t)}</a>`;
  if (/phone/.test(id)) { const digits = t.replace(/[^\d+]/g, ''); return digits ? `<a href="tel:${esc(digits)}">${esc(t)}</a>` : esc(t); }
  return esc(t);
}
function leadsCard(client, leads) {
  const title = '<h2>Lead details</h2>';
  if (!leads.connected) return `<div class="card">${title}<p class="lede">The lead count above comes from Meta Ads. The names and contact details come from a separate source, Facebook Leads, and ${esc(client.name)}'s Facebook Page isn't connected there yet.</p><p class="note">Once the page is added in Windsor.ai, every lead in the period is listed here.</p></div>`;
  if (leads.error) return `<div class="card">${title}<p class="error" role="alert">Couldn't load the lead details: ${esc(leads.error)}.</p></div>`;
  // Only show answer columns that at least one lead filled in
  const pick = (l, ids) => { for (const id of ids) { if (String(l[id] ?? '').trim()) return [id, l[id]]; } return [ids[0], '']; };
  const cols = client.leadFields.filter(([ids]) => leads.rows.some((l) => pick(l, ids)[1]));
  const head = [['Received'], ...cols.map(([, label]) => [label]), ['Campaign'], ['Ad'], ['Form']];
  const rows = leads.rows.map((l) => [fmtStamp(l.created_time), ...cols.map(([ids]) => leadCell(...pick(l, ids))), esc(l.campaign || ''), esc(l.ad_name || ''), esc(l.form_name || '')]);
  const more = leads.total > leads.rows.length ? ` Showing the latest ${num(leads.rows.length)}.` : '';
  return `<div class="card">${title}<p class="note">${num(leads.total)} ${leads.total === 1 ? 'lead' : 'leads'} from lead forms in this period, newest first. Times are Dubai time.${more} This can differ slightly from the count above, which also includes leads tracked on the website.</p>${table(head, rows, 'No lead form submissions in this period.')}</div>`;
}

function metaPage(days, client, r) {
  if (!r.ok) return shell('/meta-ads', days, client, 'Meta Ads', '', failed('Meta Ads', r));
  const d = r.data;
  const body = `${metaTiles(d)}
    <div class="card"><h2>Spend per day</h2>${chart(d.daily, 'spend', 'Spend', (v) => `${d.currency} ${dec(v, 2)}`)}</div>
    <div class="card"><h2>Campaigns</h2><p class="note">Reach counts people, so campaign reach adds up to more than the total: one person can see several campaigns.</p>${table([['Campaign'], ['Spend', 1], ['Impressions', 1], ['Reach', 1], ['Link clicks', 1], ['Cost per link click', 1], ['Leads', 1], ['Cost per lead', 1]], d.campaigns.map((c) => [esc(c.campaign), money(c.spend, d.currency), num(c.impressions), num(c.reach), num(c.link_clicks), n(c.link_clicks) ? money(ratio(c.spend, c.link_clicks), d.currency) : '—', num(c.actions_lead), n(c.actions_lead) ? money(ratio(c.spend, c.actions_lead), d.currency) : '—']), 'No campaigns ran in this period.')}</div>
    ${adsCard(d)}
    ${leadsCard(client, d.leads)}`;
  return shell('/meta-ads', days, client, 'Meta Ads', '', body);
}

// ---------- monthly SEO data (keyword rankings and ChatGPT prompts) ----------

const MARKET_NAMES = { uae_en: 'UAE · English', uae_ar: 'UAE · Arabic', ksa_en: 'KSA · English', ksa_ar: 'KSA · Arabic' };
let seoCache = null;
async function seoCall(query, options = {}) {
  let res;
  try {
    res = await fetch(`${SEO_URL}${query}`, { ...options, headers: { 'x-seo-key': SEO_KEY, 'content-type': 'application/json' }, signal: AbortSignal.timeout(60000) });
  } catch { throw new Error('Could not reach the SEO data store'); }
  if (!res.ok) throw new Error(`The SEO data store answered with status ${res.status}`);
  return res.json();
}
async function seoReport() {
  if (seoCache && Date.now() - seoCache.at < 5 * 60000) return { ok: true, data: seoCache.data };
  try { const data = await seoCall(''); seoCache = { at: Date.now(), data }; return { ok: true, data }; } catch (e) { console.error(`[seo] ${e.message}`); return { ok: false, error: e.message }; }
}
// The keyword and prompt lists live in data/. Each start syncs them to the store.
async function seedSeo() {
  if (!SEO_URL || !SEO_KEY) return;
  try {
    const read = (f) => JSON.parse(fs.readFileSync(path.join(__dirname, 'data', f), 'utf8'));
    const k = read('keywords.json'); const p = read('prompts.json');
    const out = await seoCall('?action=seed', { method: 'POST', body: JSON.stringify({ keywords: k.keywords, prompts: p.prompts, competitors: CLIENTS.prezlab.competitors }) });
    console.log(`[seo] lists synced: ${out.keywords} keywords, ${out.prompts} prompts`);
    seoCache = null;
    // If a competitor was added since the last check, look up its ads now and not at the next monthly run
    const have = new Set(((await seoCall('')).competitor_ads || []).map((c) => c.domain));
    if (CLIENTS.prezlab.competitors.some((d) => !have.has(d))) { await seoCall('?action=ads', { method: 'POST', body: '{}' }); console.log('[seo] competitor ads refreshed'); }
  } catch (e) { console.error(`[seo] list sync failed: ${e.message}`); }
}

const fmtMonth = (s) => (s ? new Date(`${String(s).slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }) : '');
function marketPills(pathname, market, days) {
  const all = [['all', 'All markets'], ...Object.entries(MARKET_NAMES)];
  return `<div class="nav markets" role="group" aria-label="Market">${all.map(([id, label]) => `<a class="pill${id === market ? ' on' : ''}" href="${pathname}?market=${id}&days=${days}"${id === market ? ' aria-current="true"' : ''}>${esc(label)}</a>`).join('')}</div>`;
}
function rankChange(k) {
  if (!k.has_prev) return '<span class="dim">—</span>';
  if (k.position == null && k.prev_position == null) return '<span class="dim">—</span>';
  if (k.position == null) return `<span class="move down">Dropped out (was ${num(k.prev_position)})</span>`;
  if (k.prev_position == null) return '<span class="move up">New in top 30</span>';
  const d = k.prev_position - k.position;
  if (d === 0) return '<span class="dim">No change</span>';
  return d > 0 ? `<span class="move up">▲ ${num(d)}</span>` : `<span class="move down">▼ ${num(-d)}</span>`;
}
const pathOf = (u) => { try { const x = new URL(u); return decodeURI(x.pathname) || '/'; } catch { return ''; } };

const FEATURE_NAMES = { ai_overview: 'AI Overview', local_pack: 'Map pack', featured_snippet: 'Featured snippet', people_also_ask: 'People also ask', video: 'Videos', images: 'Images', knowledge_graph: 'Knowledge panel', top_stories: 'Top stories', answer_box: 'Answer box', discussions_and_forums: 'Discussions and forums', perspectives: 'Perspectives', short_videos: 'Short videos' };
// Google loads these blocks after the page; the standard check sees the block but not its contents
const UNMEASURED = new Set(['ai_overview', 'people_also_ask']);
const FEATURE_SKIP = new Set(['related_searches', 'people_also_search', 'refinement_chips', 'find_results_on', 'explore_brands']);
const inMarket = (rows, market) => (market === 'all' ? rows : rows.filter((r) => r.market === market));
// Add up per-market rows into one row per name
function combine(rows, nameKey, sumKeys) {
  const map = new Map();
  for (const r of rows) {
    const cur = map.get(r[nameKey]) || { [nameKey]: r[nameKey], weight: 0, weighted: 0 };
    for (const k of sumKeys) cur[k] = (cur[k] || 0) + n(r[k]);
    if (r.avg_pos != null) { cur.weight += n(r.keywords); cur.weighted += n(r.avg_pos) * n(r.keywords); }
    map.set(r[nameKey], cur);
  }
  return [...map.values()].map((r) => ({ ...r, avg_pos: r.weight ? r.weighted / r.weight : null }));
}

function rankingsPage(days, client, res, market) {
  const title = 'Keyword rankings';
  if (!res.ok) return shell('/rankings', days, client, title, 'Checked on Google once a month.', failed(title, res), true);
  const d = res.data;
  const site = String(d.domain || '').toLowerCase();
  const rows = inMarket(d.rankings || [], market);
  const checked = rows.filter((k) => k.checked);
  const latest = checked.map((k) => k.month).sort().pop();
  const within = (x) => checked.filter((k) => k.position != null && k.position <= x).length;
  const hasPrev = rows.some((k) => k.has_prev);
  const up = rows.filter((k) => k.has_prev && k.position != null && (k.prev_position == null || k.position < k.prev_position)).length;
  const down = rows.filter((k) => k.has_prev && k.prev_position != null && (k.position == null || k.position > k.prev_position)).length;
  const pending = Number(d.rank_pending || 0);
  const detailPending = Number(d.rank_detail_pending || 0);
  const lede = checked.length
    ? `Position on Google for each keyword, top 30 results, checked once a month. Latest check: ${esc(fmtMonth(latest))}.`
    : 'Position on Google for each keyword, top 30 results. The first monthly check has not finished yet.';
  let notice = '';
  if (pending) notice = `<div class="card"><p class="lede">This month's check is in progress: ${num(pending)} keywords still to come.</p></div>`;
  else if (detailPending) notice = `<div class="card"><p class="lede">Positions are complete. Competitor and search feature details are still loading for ${num(detailPending)} keywords.</p></div>`;

  // Who holds the top 10
  const totals = d.rank_slot_totals || {};
  const slotTotal = market === 'all' ? Object.values(totals).reduce((a, v) => a + n(v), 0) : n(totals[market]);
  const rivals = top(combine(inMarket(d.rank_slots || [], market), 'domain', ['keywords', 'top3']), 'keywords', 15);
  const rivalsCard = rivals.length ? `<div class="card"><h2>Who holds the top 10</h2><p class="note">Sites that appear most often in the first 10 results across these keywords. Share is the portion of all top 10 places a site holds.</p>${table(
    [['Site'], ['Keywords in top 10', 1], ['Share of top 10 places', 1], ['In top 3', 1], ['Average position', 1]],
    rivals.map((r) => [r.domain === site ? `<b>${esc(r.domain)}</b> <span class="tag">You</span>` : esc(r.domain), num(r.keywords), slotTotal ? pct(r.keywords / slotTotal) : '—', num(r.top3), r.avg_pos != null ? dec(r.avg_pos) : '—']))}</div>` : '';

  // Search result features
  const feats = top(combine(inMarket(d.rank_features || [], market).filter((f) => !FEATURE_SKIP.has(f.feature)), 'feature', ['keywords', 'with_site']), 'keywords', 12);
  const featName = (f) => FEATURE_NAMES[f] || String(f).replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  const featCard = feats.length ? `<div class="card"><h2>Search result features</h2><p class="note">Extra blocks Google showed for these keywords, and how often ${esc(client.name)} appears inside them. For AI Overviews and People also ask, the check records that the block appeared but not what is inside it, so whether ${esc(client.name)} is in them is not measured yet.</p>${table(
    [['Feature'], ['Keywords showing it', 1], [`With ${client.name} in it`, 1], ['Share', 1]],
    feats.map((f) => (UNMEASURED.has(f.feature)
      ? [esc(featName(f.feature)), num(f.keywords), '<span class="dim">Not measured yet</span>', '<span class="dim">—</span>']
      : [esc(featName(f.feature)), num(f.keywords), num(f.with_site), f.keywords ? pct(f.with_site / f.keywords, 0) : '—'])))}</div>` : '';

  const head = [['Keyword'], ...(market === 'all' ? [['Market']] : []), ['Position', 1], ...(hasPrev ? [['Change', 1]] : []), ['Ranking page']];
  const body = `${marketPills('/rankings', market, days)}${notice}
    <div class="tiles">${tile('Keywords tracked', num(rows.length))}${tile('In the top 3', num(within(3)))}${tile('In the top 10', num(within(10)))}${tile('In the top 30', num(within(30)))}${tile('Not in the top 30', num(checked.filter((k) => k.position == null).length))}${hasPrev ? tile('Moved up', num(up)) + tile('Moved down', num(down)) : ''}</div>
    <div class="two">${rivalsCard}${featCard}</div>
    <div class="card"><div class="src"><h2>Keywords</h2>${toggle('top10', 'Top 10 only', ' data-col="Position" data-max="10"')}</div><p class="note">A dash under Position means the site was not in the top 30.${hasPrev ? ' Change compares with the previous monthly check.' : ' Changes will show from the second monthly check.'}</p>${table(head,
    rows.map((k) => [esc(k.keyword), ...(market === 'all' ? [esc(MARKET_NAMES[k.market] || k.market)] : []), k.position != null ? num(k.position) : '<span class="dim">—</span>', ...(hasPrev ? [rankChange(k)] : []), k.url ? `<a href="${esc(k.url)}" rel="noopener noreferrer" target="_blank">${esc(pathOf(k.url))}</a>` : '<span class="dim">—</span>']),
    'No keywords in this market.')}</div>`;
  return shell('/rankings', days, client, title, lede, body, true);
}

// One name per company, however ChatGPT writes it
const GENERIC_FIRST = new Set(['the', 'presentation', 'presentations', 'design', 'creative', 'digital', 'pitch', 'slide', 'slides', 'ppt', 'powerpoint', 'studio', 'agency', 'brand', 'make', 'solid', 'شركة', 'وكالة', 'مؤسسة', 'استوديو']);
const cleanWord = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
function brandLabel(raw) {
  return String(raw || '').split(/\s+[-–—|:]\s+/)[0].replace(/\s+(llc|l\.l\.c\.?|fz-?llc|fzco|fze|ltd\.?|inc\.?|co\.?)$/i, '').replace(/[.,]+$/, '').trim();
}
function brandKey(raw) {
  const words = brandLabel(raw).split(/\s+/).map(cleanWord).filter(Boolean);
  if (!words.length) return '';
  return GENERIC_FIRST.has(words[0]) && words[1] ? `${words[0]} ${words[1]}` : words[0];
}
const isOurBrand = (key) => /^(prezlab|prez|بريزلاب|بريز)/.test(key);

function promptsPage(days, client, res, market) {
  const title = 'ChatGPT prompts';
  if (!res.ok) return shell('/chatgpt', days, client, title, 'Checked on ChatGPT once a month.', failed(title, res), true);
  const all = res.data.prompts || [];
  const rows = market === 'all' ? all : all.filter((p) => p.market === market);
  const done = rows.filter((p) => p.status === 'done');
  const latest = done.map((p) => p.month).sort().pop();
  const mentioned = done.filter((p) => p.mentioned);
  const grouped = (p) => { const keys = []; const labels = []; for (const raw of p.brands || []) { const k = brandKey(raw); if (k && !keys.includes(k)) { keys.push(k); labels.push(brandLabel(raw)); } } return { keys, labels }; };
  const placeOf = (p) => { const i = grouped(p).keys.findIndex(isOurBrand); return i >= 0 ? i + 1 : null; };
  const others = (p) => { const g = grouped(p); const list = g.labels.filter((_, i) => !isOurBrand(g.keys[i])).slice(0, 5); return list.length ? esc(list.join(', ')) : '<span class="dim">—</span>'; };
  const placed = mentioned.filter((p) => placeOf(p) != null);
  const pending = Number(res.data.prompt_pending || 0);
  const lede = done.length
    ? `Whether ChatGPT names ${esc(client.name)} when asked these non-branded questions. Checked once a month with web search on. Latest check: ${esc(fmtMonth(latest))}.`
    : `Whether ChatGPT names ${esc(client.name)} when asked these non-branded questions. The first monthly check has not run yet.`;
  const notice = pending ? `<div class="card"><p class="lede">This month's check is in progress: ${num(pending)} prompts still to come.</p></div>` : '';
  const state = (p) => {
    if (p.status === 'failed') return '<span class="dim">Check failed</span>';
    if (p.status !== 'done') return '<span class="dim">Not checked yet</span>';
    return p.mentioned ? '<span class="score warm">Mentioned</span>' : '<span class="score cold">Not mentioned</span>';
  };
  const trend = (p) => {
    if (p.status !== 'done' || p.prev_mentioned == null) return '<span class="dim">—</span>';
    if (p.mentioned && !p.prev_mentioned) return '<span class="move up">Newly mentioned</span>';
    if (!p.mentioned && p.prev_mentioned) return '<span class="move down">No longer mentioned</span>';
    return '<span class="dim">No change</span>';
  };
  // ChatGPT writes the same company several ways ("PrezLab", "Prezlab - Presentation Design Agency Dubai").
  // Group them under one name, and count each prompt once per company.
  const tally = new Map();
  for (const p of done) {
    const seen = new Set();
    for (const raw of p.brands || []) {
      const key = brandKey(raw);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const t = tally.get(key) || { key, names: new Map(), prompts: 0 };
      t.prompts++;
      const label = brandLabel(raw);
      t.names.set(label, (t.names.get(label) || 0) + 1);
      tally.set(key, t);
    }
  }
  const brands = [...tally.values()].map((t) => ({ ...t, brand: [...t.names.entries()].sort((x, y) => y[1] - x[1] || x[0].length - y[0].length)[0][0] }))
    .sort((x, y) => y.prompts - x.prompts || x.brand.localeCompare(y.brand)).slice(0, 15);
  const ours = brands.findIndex((x) => isOurBrand(x.key));
  const standing = !done.length ? '' : ours === 0 ? `${esc(client.name)} is the company named most often here.` : ours > 0 ? `${esc(client.name)} is number ${ours + 1} here.` : `${esc(client.name)} is not among the companies named here.`;
  const checkedList = `<details class="more"><summary>Show the ${num(done.length)} prompts checked</summary><ol>${done.map((p) => `<li><span dir="auto">${esc(p.prompt)}</span> <span class="dim">· ${esc(MARKET_NAMES[p.market] || p.market)} · ${(p.brands || []).some((x) => isOurBrand(brandKey(x))) ? 'named you' : 'did not name you'}</span></li>`).join('')}</ol></details>`;
  const brandCard = brands.length ? `<div class="card"><h2>Companies ChatGPT names most</h2><p class="note">How many of the checked prompts listed each company. ${standing} This counts companies ChatGPT listed as a business, so a passing mention in the text is not included and your figure can be lower than the mention count above.</p>${table(
    [['Company'], ['Prompts', 1], ['Share of prompts', 1]],
    brands.map((x) => [isOurBrand(x.key) ? `<b>${esc(x.brand)}</b> <span class="tag">You</span>` : esc(x.brand), num(x.prompts), pct(x.prompts / done.length, 0)]))}${checkedList}</div>` : '';
  const site = String(res.data.domain || '').toLowerCase();
  const srcs = top(combine(inMarket(res.data.prompt_sources || [], market), 'domain', ['prompts']), 'prompts', 15);
  const sourceCard = srcs.length ? `<div class="card"><h2>Sites ChatGPT cites</h2><p class="note">The pages it drew on for these answers. Being listed or mentioned on the sites near the top helps you get named.</p>${table(
    [['Site'], ['Prompts citing it', 1]],
    srcs.map((x) => [x.domain === site || x.domain.endsWith(`.${site}`) ? `<b>${esc(x.domain)}</b> <span class="tag">You</span>` : esc(x.domain), num(x.prompts)]))}${checkedList}</div>` : '';
  // Why did ChatGPT pick them? Look at the prompts that named competitors but not us, and at what it cited there.
  const lost = done.filter((p) => !p.mentioned && grouped(p).keys.some((k) => !isOurBrand(k)));
  const won = done.filter((p) => p.mentioned);
  const hostKey = (d) => String(d || '').toLowerCase().replace(/^www\./, '').split('.')[0].replace(/[^a-z0-9]/g, '');
  const ownedBy = (domain, p) => { const h = hostKey(domain); if (h.length < 4) return null; const g = grouped(p); const i = g.keys.findIndex((k) => { const kk = k.replace(/[^a-z0-9]/g, ''); return kk.length >= 4 && (h.includes(kk) || kk.includes(h)); }); return i >= 0 ? g.labels[i] : null; };
  const httpsLink = (u, text) => { try { const x = new URL(String(u || '')); return x.protocol === 'https:' ? `<a href="${esc(x.href)}" rel="noopener noreferrer" target="_blank">${esc(text)}</a>` : esc(text); } catch { return esc(text); } };
  const srcMap = new Map();
  for (const p of lost) {
    const seen = new Set();
    for (const sc of p.sources || []) {
      const dom = String(sc.domain || '').toLowerCase(); if (!dom || seen.has(dom)) continue; seen.add(dom);
      const row = srcMap.get(dom) || { domain: dom, lost: 0, owner: null, url: sc.url, title: sc.title, rivals: new Map() };
      row.lost++; row.owner = row.owner || ownedBy(dom, p);
      grouped(p).labels.forEach((label, i) => { const k = grouped(p).keys[i]; if (isOurBrand(k)) return; const t = row.rivals.get(k) || [label, 0]; t[1]++; row.rivals.set(k, t); });
      srcMap.set(dom, row);
    }
  }
  const wonCount = (dom) => won.filter((p) => (p.sources || []).some((x) => String(x.domain || '').toLowerCase() === dom)).length;
  const srcRows = [...srcMap.values()].map((r) => ({ ...r, won: wonCount(r.domain) })).sort((x, y) => y.lost - x.lost || x.won - y.won);
  const third = srcRows.filter((r) => !r.owner).slice(0, 15);
  const own = srcRows.filter((r) => r.owner).slice(0, 8);
  const rivalTally = new Map();
  for (const p of lost) grouped(p).labels.forEach((label, i) => { const k = grouped(p).keys[i]; if (isOurBrand(k)) return; const t = rivalTally.get(k) || { label, n: 0 }; t.n++; rivalTally.set(k, t); });
  const topRivals = [...rivalTally.values()].sort((x, y) => y.n - x.n).slice(0, 4);
  const verdict = (r) => (r.won ? `<span class="dim">Also cited in ${num(r.won)} ${r.won === 1 ? 'prompt' : 'prompts'} that name you</span>` : '<span class="move down">Never cited when you are named</span>');
  const lostList = `<details class="more"><summary>Show the ${num(lost.length)} prompts and what ChatGPT cited for each</summary><ol>${lost.map((p) => { const g = grouped(p); return `<li><span dir="auto"><b>${esc(p.prompt)}</b></span> <span class="dim">· ${esc(MARKET_NAMES[p.market] || p.market)}</span><br><span class="dim">Named:</span> ${esc(g.labels.filter((_, i) => !isOurBrand(g.keys[i])).slice(0, 8).join(', ') || '—')}<br><span class="dim">Cited:</span> ${(p.sources || []).slice(0, 10).map((x) => httpsLink(x.url, x.domain)).join(', ') || '<span class="dim">no sources shown</span>'}</li>`; }).join('')}</ol></details>`;
  const whyCard = !done.length ? '' : !lost.length
    ? `<div class="card"><h2>Why did ChatGPT pick them?</h2><p class="empty">There are no checked prompts${market === 'all' ? '' : ' in this market'} where ChatGPT named competitors and left ${esc(client.name)} out.</p></div>`
    : `<div class="card"><h2>Why did ChatGPT pick them?</h2>
      <p class="lede">In <b>${num(lost.length)} of ${num(done.length)}</b> prompts, ChatGPT named competitors and not ${esc(client.name)}.${topRivals.length ? ` It most often named ${esc(topRivals.map((r) => `${r.label} (${r.n})`).join(', '))}.` : ''}</p>
      <p class="note">These are the sites it drew on for those answers. The ones that never appear when you are named are the clearest gaps: directories, rankings and articles where competitors are listed and you may not be.</p>
      <h3 class="subhead">Sites to get listed or mentioned on</h3>
      ${table([['Site'], ['Prompts you lost that cite it', 1], ['Competitors named there'], ['Where you stand']],
        third.map((r) => [httpsLink(r.url, r.domain), num(r.lost), esc([...r.rivals.values()].sort((x, y) => y[1] - x[1]).slice(0, 3).map((x) => x[0]).join(', ')), verdict(r)]),
        'ChatGPT showed no third-party sources for these prompts.')}
      ${own.length ? `<h3 class="subhead">Competitors' own pages it cited</h3><p class="note">Where ChatGPT quoted a competitor's site directly. Worth reading to see what those pages say that yours do not.</p>${table([['Page'], ['Competitor'], ['Prompts', 1]], own.map((r) => [httpsLink(r.url, r.title ? `${r.domain}: ${String(r.title).slice(0, 70)}` : r.domain), esc(r.owner), num(r.lost)]))}` : ''}
      ${lostList}
      <p class="note">ChatGPT's answers vary between asks, and a cited site did not necessarily decide the answer. Treat this as a list of leads to check, not proof.</p></div>`;
  const body = `${marketPills('/chatgpt', market, days)}${notice}
    <div class="tiles">${tile('Prompts tracked', num(rows.length))}${tile('Mentioned in', done.length ? `${num(mentioned.length)} of ${num(done.length)}` : '—')}${tile('Mention rate', done.length ? pct(mentioned.length / done.length, 0) : '—')}${tile('Site cited as a source', done.length ? num(done.filter((p) => p.cited).length) : '—')}${tile('Average place when named', placed.length ? dec(placed.reduce((a, p) => a + placeOf(p), 0) / placed.length) : '—')}</div>
    <div class="card"><h2>Prompts</h2><p class="note">Place is the order in which ChatGPT named ${esc(client.name)} among the companies in its answer. ChatGPT's answers vary from one ask to the next, so treat a single month as a sample.</p>${table(
    [['Prompt'], ...(market === 'all' ? [['Market']] : []), ['Result'], ['Place', 1], ['Source cited'], ['Since last month'], ['Other companies named']],
    rows.map((p) => [`<span dir="auto">${esc(p.prompt)}</span>`, ...(market === 'all' ? [esc(MARKET_NAMES[p.market] || p.market)] : []), state(p), placeOf(p) != null ? num(placeOf(p)) : '<span class="dim">—</span>', p.status === 'done' ? (p.cited ? 'Yes' : 'No') : '<span class="dim">—</span>', trend(p), others(p)]),
    'No prompts in this market.')}</div>
    ${whyCard}
    <div class="two">${brandCard}${sourceCard}</div>`;
  return shell('/chatgpt', days, client, title, lede, body, true);
}

function competitorAdsPage(days, client, res) {
  const title = 'Competitor ads';
  const lede = 'Ads each competitor has run on Google (Search, YouTube, Display and Maps), from Google\'s Ads Transparency Center. Checked once a month.';
  if (!res.ok) return shell('/competitor-ads', days, client, title, lede, failed(title, res), true);
  const site = String(res.data.domain || '').toLowerCase();
  const rows = (res.data.competitor_ads || []).filter((c) => client.competitors.includes(c.domain)).sort((a, b) => b.total - a.total);
  if (!rows.length) return shell('/competitor-ads', days, client, title, lede, '<div class="card"><p class="empty">The first check has not run yet.</p></div>', true);
  const day = (v) => { const d = new Date(String(v || '').replace(' ', 'T').replace(' +00:00', 'Z')); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }); };
  const stamp = (v) => { const d = new Date(String(v || '').replace(' ', 'T').replace(' +00:00', 'Z')); return Number.isNaN(d.getTime()) ? 0 : d.getTime(); };
  const FORMAT = { text: 'Text', image: 'Image', video: 'Video' };
  const summary = table([['Advertiser'], ['Ads found', 1], ['Text', 1], ['Image', 1], ['Video', 1], ['Seen in the last 30 days', 1], ['Newest ad first shown', 1]],
    rows.map((c) => {
      const count = (f) => c.ads.filter((a) => a.format === f).length;
      const recent = c.ads.filter((a) => Date.now() - stamp(a.last) < 30 * DAY).length;
      const newest = Math.max(0, ...c.ads.map((a) => stamp(a.first)));
      return [c.domain === site ? `<b>${esc(c.domain)}</b> <span class="tag">You</span>` : esc(c.domain), num(c.total), num(count('text')), num(count('image')), num(count('video')), num(recent), newest ? esc(day(new Date(newest).toISOString())) : '<span class="dim">—</span>'];
    }));
  const blocks = rows.map((c) => {
    const ads = [...c.ads].sort((a, b) => stamp(b.last) - stamp(a.last)).slice(0, 12);
    const name = (c.ads[0] && c.ads[0].advertiser) || '';
    const head = `<div class="src"><h2>${esc(c.domain)}${c.domain === site ? ' <span class="tag">You</span>' : ''}</h2>${name ? `<span class="sub">Advertiser: ${esc(name)}</span>` : ''}</div>`;
    if (!c.ads.length) return `<section>${head}<div class="card"><p class="empty">${c.note && !/no search results/i.test(c.note) ? `The check could not be completed: ${esc(c.note)}.` : 'No Google ads found for this site. It may not advertise on Google, or it may advertise under a different company name.'}</p></div></section>`;
    const cards = ads.map((a) => {
      const img = safeUrl(a.img, ['tpc.googlesyndication.com']);
      const link = safeUrl(a.url, ['adstransparency.google.com']);
      return `<article class="ad gad">${img ? `<img src="${esc(img)}" alt="Preview of a ${esc(FORMAT[a.format] || '')} ad by ${esc(a.advertiser || c.domain)}" loading="lazy">` : '<div class="ad-noimg wide">No preview</div>'}
        <p class="sub"><span class="score cold">${esc(FORMAT[a.format] || 'Ad')}</span> First shown ${esc(day(a.first))} · last shown ${esc(day(a.last))}</p>
        ${link ? `<p class="sub"><a href="${esc(link)}" rel="noopener noreferrer" target="_blank">Open in Ads Transparency Center</a></p>` : ''}</article>`;
    }).join('');
    return `<section>${head}<p class="note">${num(c.total)} ads found${c.prev_total != null ? `, ${num(c.prev_total)} at the previous check` : ''}. Showing the ${num(ads.length)} most recently shown.</p><div class="ads">${cards}</div></section>`;
  }).join('');
  const body = `<div class="card"><h2>Summary</h2><p class="note">Counts cover up to 80 of each advertiser's ads. Google's Ads Transparency Center does not publish spend, clicks or keywords, and it does not cover Meta ads.</p>${summary}</div>${blocks}`;
  return shell('/competitor-ads', days, client, title, lede, body, true);
}

// ---------- website visitors by company (same data as the separate visitor dashboard) ----------

const KIND = {
  business: 'Company', education: 'Education', government: 'Government',
  isp: 'Internet provider', hosting: 'Hosting, cloud or VPN', unknown: 'Unknown',
};
const IDENTIFIED = ['business', 'education', 'government'];

function fmtWhen(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Dubai' });
}
function fmtTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'Asia/Dubai' });
}
function fmtDur(seconds) {
  if (seconds === null || seconds === undefined || seconds === '') return '—';
  const s = Math.round(Number(seconds));
  if (!Number.isFinite(s)) return '—';
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}
const siteName = (x) => (x === '*' ? 'Test site' : x);
const fmtPct = (v) => (v === null || v === undefined || v === '' ? '—' : `${Math.round(Number(v))}%`);
const place = (city, country) => [city, country].filter(Boolean).join(', ') || '—';

function barList(rows, label, key, highlight) {
  const max = Math.max(1, ...rows.map((r) => Number(r[key]) || 0));
  return `<div class="bars">${rows.map((r) => `<div class="bar"><span>${esc(label(r))}</span>
    <div class="track"><div class="fill${highlight && highlight(r) ? ' id' : ''}" style="width:${(100 * (Number(r[key]) || 0) / max).toFixed(1)}%"></div></div>
    <span class="r">${num(r[key])}</span></div>`).join('')}</div>`;
}

const ACTION = {
  form_submit: 'Form submitted', cta_click: 'Contact or quote button', phone_click: 'Phone link',
  email_click: 'Email link', whatsapp_click: 'WhatsApp link', download: 'File download',
};
function scoreTag(score) {
  const n = Math.round(Number(score) || 0);
  const level = n >= 60 ? 'hot' : n >= 30 ? 'warm' : 'cold';
  return `<span class="score ${level}">${level === 'hot' ? 'Hot' : level === 'warm' ? 'Warm' : 'Cold'} ${n}</span>`;
}
const orgLink = (c, days) => `/visitors/org?name=${encodeURIComponent(c.company)}&site=${encodeURIComponent(c.site)}&days=${days}`;

function dashboardPage(report, recent, days, error) {
  const r = report || {};
  const s = r.summary || {};
  const companies = r.companies || [];
  const pages = r.pages || [];
  const topPages = r.top_pages || [];
  const channels = r.channels || [];
  const campaigns = r.campaigns || [];
  const devices = r.devices || [];
  const actions = r.actions || [];
  const countries = r.countries || [];
  const cities = r.cities || [];
  const industries = r.industries || [];
  const types = r.types || [];

  const period = VPERIODS.map((p) => `<a class="pill${p === days ? ' on' : ''}" href="/visitors?days=${p}">${p} days</a>`).join('');

  const lede = error ? ''
    : Number(s.companies) > 0
      ? `<p class="lede"><b>${num(s.companies)}</b> organisations identified among <b>${num(s.visitors)}</b> visitors in the last ${days} days, a match rate of <b>${num(s.match_pct)}%</b>. <b>${num(s.hot)}</b> are hot leads.</p>`
      : `<p class="lede">No organisations identified yet among <b>${num(s.visitors)}</b> visitors in the last ${days} days. Most traffic comes from home broadband, mobile networks and hosting, which can't be tied to a company.</p>`;

  const timed = Number(s.timed_views) || 0;
  const tiles = error ? '' : `<section class="tiles">
    <div class="card"><p class="label">Organisations identified</p><div class="big">${num(s.companies)}</div><p class="sub">Last ${days} days</p></div>
    <div class="card"><p class="label">Hot leads</p><div class="big">${num(s.hot)}</div><p class="sub">Score of 60 or more</p></div>
    <div class="card"><p class="label">Visitors</p><div class="big">${num(s.visitors)}</div><p class="sub">${num(s.returning_visitors)} returning</p></div>
    <div class="card"><p class="label">Visits</p><div class="big">${num(s.sessions)}</div><p class="sub">${num(s.page_views)} page views</p></div>
    <div class="card"><p class="label">Average time on page</p><div class="big">${fmtDur(s.avg_seconds)}</div><p class="sub">${timed ? `From ${num(timed)} timed page views` : 'No timed page views yet'}</p></div>
    <div class="card"><p class="label">Key actions</p><div class="big">${num(s.actions)}</div><p class="sub">Clicks, downloads and forms</p></div>
  </section>`;

  const companyRows = companies.map((c) => `<tr>
    <td class="name"><a href="${orgLink(c, days)}">${esc(c.company)}</a>${Number(c.days_seen) > 1 ? '<span class="tag">Returning</span>' : ''}${c.id_via === 'form' ? '<span class="tag alt">Via form</span>' : ''}</td>
    <td>${scoreTag(c.score)}</td>
    <td>${esc(c.industry || KIND[c.kind] || '—')}</td><td>${esc(place(c.city, c.country))}</td>
    <td>${esc(c.channel || '—')}</td>
    <td class="r">${num(c.sessions)}</td><td class="r">${num(c.page_views)}</td>
    <td class="r">${Number(c.total_seconds) > 0 ? fmtDur(c.total_seconds) : '—'}</td><td class="r">${num(c.actions)}</td>
    <td class="when">${esc(fmtWhen(c.last_seen))}</td></tr>`).join('');

  const pageRows = pages.map((p) => `<tr>
    <td class="name"><a href="${orgLink(p, days)}">${esc(p.company)}</a></td><td class="page">${esc(p.page)}</td>
    <td class="r">${fmtDur(p.seconds)}</td><td class="r">${fmtPct(p.scroll)}</td><td class="when">${esc(fmtWhen(p.seen))}</td></tr>`).join('');

  const topRows = topPages.map((p) => `<tr>
    <td class="page">${esc(p.page)}</td><td class="r">${num(p.views)}</td><td class="r">${num(p.visitors)}</td>
    <td class="r">${fmtDur(p.avg_seconds)}</td><td class="r">${fmtPct(p.avg_scroll)}</td></tr>`).join('');

  const recentRows = (recent || []).map((v) => `<tr>
    <td class="when">${esc(fmtWhen(v.started))}</td>
    <td class="name">${v.company ? `<a href="${orgLink(v, days)}">${esc(v.company)}</a>` : `<span class="dim">Unidentified · ${esc(KIND[v.kind] || v.kind || 'Unknown')}</span>`}</td>
    <td class="page">${esc(v.entry_page)}</td><td>${esc(v.channel || '—')}</td>
    <td class="r">${num(v.views)}</td><td class="r">${Number(v.seconds) > 0 ? fmtDur(v.seconds) : '—'}</td><td class="r">${num(v.actions)}</td>
    <td>${esc(place(v.city, v.country))}</td>
    <td><a href="${visitorLink(v.visitor, v.site, days)}">Journey</a></td></tr>`).join('');

  const campaignRows = campaigns.map((c) => `<tr>
    <td class="page">${esc(c.campaign)}</td><td>${esc(c.source || '—')}</td><td>${esc(c.channel || '—')}</td>
    <td class="r">${num(c.sessions)}</td><td class="r">${num(c.identified)}</td></tr>`).join('');

  const body = error ? `<section class="card"><p class="error" role="alert">The data couldn't be loaded: ${esc(error)}</p></section>` : `
    ${tiles}
    <section class="card"><h2>Organisations that visited</h2>
      <p class="note">Ranked by lead score, which adds up pages viewed, service and contact pages, time on site, return visits and key actions. Open a name for its full timeline. Names come from internet registry records or a work email domain given on a form, and industry is a guess from the name, so both may need correcting.</p>
      ${companies.length ? `<div class="scroll"><table><thead><tr><th>Organisation</th><th>Score</th><th>Industry</th><th>Location</th><th>Source</th><th class="r">Visits</th><th class="r">Views</th><th class="r">Time on site</th><th class="r">Actions</th><th>Last seen</th></tr></thead><tbody>${companyRows}</tbody></table></div>`
        : '<p class="empty">No organisations yet. They appear here once someone visits from an office network or submits a form with a work email.</p>'}
    </section>
    <section class="card"><h2>Recent visits</h2>
      <p class="note">The latest 50 visits from everyone, identified or not. Open Journey to see the pages, time and actions for that visitor.</p>
      ${recentRows ? `<div class="scroll"><table><thead><tr><th>Started</th><th>Who</th><th>Entry page</th><th>Source</th><th class="r">Pages</th><th class="r">Time</th><th class="r">Actions</th><th>Location</th><th></th></tr></thead><tbody>${recentRows}</tbody></table></div>`
        : '<p class="empty">No visits yet.</p>'}
    </section>
    <section class="card"><h2>What they looked at</h2>
      <p class="note">The latest 100 page views from identified organisations, with active time on the page and how far down they scrolled. Times are Dubai time.</p>
      ${pages.length ? `<div class="scroll"><table><thead><tr><th>Organisation</th><th>Page</th><th class="r">Time</th><th class="r">Scrolled</th><th>When</th></tr></thead><tbody>${pageRows}</tbody></table></div>`
        : '<p class="empty">No page views from identified organisations yet.</p>'}
    </section>
    <div class="two">
      <section class="card"><h2>Traffic sources</h2><p class="note">Visits by where they came from, all traffic. Visits logged before source tracking count as Direct.</p>
        ${channels.length ? barList(channels, (x) => x.channel, 'sessions', () => true) : '<p class="empty">No visits yet.</p>'}</section>
      <section class="card"><h2>Key actions</h2><p class="note">Clicks on contact and quote buttons, phone, email and WhatsApp links, downloads and form submissions.</p>
        ${actions.length ? barList(actions, (x) => ACTION[x.name] || x.name, 'count', () => true) : '<p class="empty">No actions recorded yet.</p>'}</section>
    </div>
    <section class="card"><h2>Campaigns</h2>
      <p class="note">Visits that arrived with a campaign tag in the link, and how many came from an identified organisation.</p>
      ${campaigns.length ? `<div class="scroll"><table><thead><tr><th>Campaign</th><th>Source</th><th>Channel</th><th class="r">Visits</th><th class="r">Identified</th></tr></thead><tbody>${campaignRows}</tbody></table></div>`
        : '<p class="empty">No tagged campaign visits yet.</p>'}
    </section>
    <section class="card"><h2>Top pages</h2>
      <p class="note">The 20 most viewed pages across all visitors, identified or not.</p>
      ${topPages.length ? `<div class="scroll"><table><thead><tr><th>Page</th><th class="r">Views</th><th class="r">Visitors</th><th class="r">Avg time</th><th class="r">Avg scrolled</th></tr></thead><tbody>${topRows}</tbody></table></div>`
        : '<p class="empty">No page views tracked yet.</p>'}
    </section>
    <div class="two">
      <section class="card"><h2>Countries</h2><p class="note">Visitors by country, all traffic.</p>
        ${countries.length ? barList(countries, (x) => x.country, 'visitors', () => true) : '<p class="empty">No visitors yet.</p>'}</section>
      <section class="card"><h2>Cities</h2><p class="note">Visitors by city, all traffic. City is approximate.</p>
        ${cities.length ? barList(cities, (x) => place(x.city, x.country), 'visitors', () => true) : '<p class="empty">No visitors yet.</p>'}</section>
    </div>
    <div class="two">
      <section class="card"><h2>Industries</h2><p class="note">Identified organisations by industry.</p>
        ${industries.length ? barList(industries, (x) => x.industry, 'companies', () => true) : '<p class="empty">No organisations identified yet.</p>'}</section>
      <section class="card"><h2>Devices</h2><p class="note">Visitors by device, all traffic.</p>
        ${devices.length ? barList(devices, (x) => x.device, 'visitors', () => true) : '<p class="empty">No visitors yet.</p>'}</section>
    </div>
    <section class="card"><h2>Where all visits come from</h2><p class="note">Page views by kind of network. Only the highlighted kinds count as identified.</p>
      ${types.length ? barList(types, (x) => KIND[x.kind] || x.kind, 'views', (x) => IDENTIFIED.includes(x.kind)) : '<p class="empty">No visits tracked yet.</p>'}</section>`;

  return page('Website visitors by company', `<div class="wrap">
    ${brandHtml}
    ${navHtml('/visitors', days === 30 ? 28 : days)}
    ${(setStamp(Date.now(), 'live'), takeStamp())}
    <div class="top">
      <div><h1>Website visitors by company</h1>${lede}</div>
      <div class="tools periods">${period}</div>
    </div>${body}</div>`);
}

// ---------- decision makers (Crustdata), looked up only when someone presses the button ----------

const peopleCache = new Map(); // organisation -> { at, people, company, error }
let PEOPLE = null;             // set just before an organisation page is built
const peopleKey = (name, site) => `${site}|${name}`.toLowerCase();
const SENIOR = ['Owner / Partner', 'CXO', 'Vice President', 'Director'];
const BUYER_TITLE = /market|commun|brand|strateg|investor|corporate affairs|public relations|chief|ceo|managing director|founder|president|business development|transformation/i;

async function crust(path, body) {
  let res;
  try {
    res = await fetch(`${CRUSTDATA_BASE}${path}`, { method: 'POST', headers: { authorization: `Bearer ${CRUSTDATA_KEY}`, 'content-type': 'application/json', 'x-api-version': '2025-11-01' }, body: JSON.stringify(body), signal: AbortSignal.timeout(45000) });
  } catch { throw new Error('Crustdata could not be reached'); }
  let data = null;
  try { data = await res.json(); } catch { /* handled below */ }
  if (!res.ok) {
    const said = data && (typeof data.error === 'string' ? data.error : data.error && data.error.message) || (data && data.message) || '';
    if (res.status === 401 || res.status === 403) throw new Error('Crustdata rejected the API key');
    if (/credit/i.test(said) || res.status === 402) throw new Error('The Crustdata account has no credits left');
    throw new Error(`Crustdata answered with status ${res.status}${said ? `: ${String(said).slice(0, 140)}` : ''}`);
  }
  return data;
}

async function findPeople(company) {
  const ident = await crust('/company/identify', { names: [company] });
  const groups = Array.isArray(ident) ? ident : (ident && (ident.results || ident.data)) || [];
  const match = groups.flatMap((g) => g.matches || []).sort((a, b) => n(b.confidence_score) - n(a.confidence_score))[0];
  const info = match && match.company_data;
  if (!info || !info.crustdata_company_id) return { company: null, people: [], error: 'Crustdata has no company matching this name, so there is nobody to look up. The name may be a network label and not a business.' };
  const matched = { id: info.crustdata_company_id, name: (info.basic_info && info.basic_info.name) || company, confidence: n(match.confidence_score) };
  const found = await crust('/person/search', {
    filters: { op: 'and', conditions: [
      { field: 'experience.employment_details.current.company_id', type: '=', value: matched.id },
      { field: 'experience.employment_details.current.seniority_level', type: 'in', value: SENIOR },
    ] },
    limit: 12, fields: ['basic_profile', 'experience', 'social_handles'],
  });
  const people = ((found && found.profiles) || []).map((p) => {
    const cur = ((((p.experience || {}).employment_details || {}).current) || []);
    const job = cur.find((j) => n(j.crustdata_company_id || j.company_id) === n(matched.id)) || cur[0] || {};
    const bp = p.basic_profile || {};
    const loc = bp.location || {};
    return { name: bp.name || '', title: job.title || bp.current_title || bp.headline || '', seniority: job.seniority_level || '', location: [loc.city, loc.country].filter(Boolean).join(', ') || loc.raw || '', url: (((p.social_handles || {}).professional_network_identifier) || {}).profile_url || '' };
  }).filter((p) => p.name).sort((a, b) => BUYER_TITLE.test(b.title) - BUYER_TITLE.test(a.title));
  return { company: matched, people, total: n(found && found.total_count), error: null };
}

function peopleCard(d, days) {
  const title = '<h2 id="people">Decision makers</h2>';
  if (!CRUSTDATA_KEY) return `<section class="card">${title}<p class="lede">This can list senior people at an organisation, with their job titles and LinkedIn profiles.</p><p class="note">To switch it on, add a Crustdata API key to this service in Render as <code>CRUSTDATA_API_KEY</code>.</p></section>`;
  const got = PEOPLE;
  const form = (label) => `<form method="post" action="/visitors/people"><input type="hidden" name="name" value="${esc(d.company)}"><input type="hidden" name="site" value="${esc(d.site)}"><input type="hidden" name="days" value="${days}"><button class="pill on" type="submit">${label}</button></form>`;
  if (!got) return `<section class="card">${title}<p class="lede">Look up senior people at ${esc(d.company)}: directors and above, with job titles and LinkedIn profiles.</p><p class="note">Each press looks up to 12 people and uses Crustdata credits, about 0.03 per person returned. No email addresses or phone numbers are fetched.</p>${form('Find decision makers')}</section>`;
  if (got.error) return `<section class="card">${title}<p class="error" role="alert">${esc(String(got.error).replace(/\.+$/, ""))}.</p>${form('Try again')}</section>`;
  const link = (u) => { const safe = safeUrl(u, ['linkedin.com']); return safe ? `<a href="${esc(safe)}" rel="noopener noreferrer" target="_blank">LinkedIn profile</a>` : '<span class="dim">—</span>'; };
  const sure = got.company.confidence >= 0.8 ? '' : ' Crustdata was not confident about this match, so check it is the right company.';
  return `<section class="card">${title}<p class="note">Matched to <b>${esc(got.company.name)}</b> in Crustdata.${sure} Looked up ${esc(fmtFull(got.at))}. People whose titles suggest marketing, communications, strategy or leadership are listed first.</p>${table(
    [['Name'], ['Title'], ['Level'], ['Location'], ['Profile']],
    got.people.map((p) => [`<b>${esc(p.name)}</b>`, esc(p.title || '—'), esc(p.seniority || '—'), esc(p.location || '—'), link(p.url)]),
    'Crustdata lists no directors or more senior people at this company.')}${got.total > got.people.length ? `<p class="note">${num(got.total)} senior people on record; showing the first ${num(got.people.length)}.</p>` : ''}</section>`;
}

function orgPage(detail, listed, journeys, days, error) {
  const d = detail || {};
  const s = d.summary || {};
  const events = d.events || [];
  const back = `<a class="pill" href="/visitors?days=${days}">Back to all organisations</a>`;

  if (error || !s.page_views) {
    return page('Organisation', `<div class="wrap">${brandHtml}
    ${navHtml('/visitors', days === 30 ? 28 : days)}
    ${(setStamp(Date.now(), 'live'), takeStamp())}<div class="top"><div><h1>Organisation</h1></div><div class="tools">${back}</div></div>
      <section class="card"><p class="${error ? 'error' : 'empty'}">${error ? `The data couldn't be loaded: ${esc(error)}` : `No visits from this organisation in the last ${days} days.`}</p></section></div>`);
  }

  const tags = `${listed ? scoreTag(listed.score) : ''}${Number(s.days_seen) > 1 ? '<span class="tag">Returning</span>' : ''}${s.id_via === 'form' ? '<span class="tag alt">Via form</span>' : ''}`;
  const facts = [s.industry || KIND[s.kind], place(s.city, s.country), siteName(d.site)].filter((x) => x && x !== '—').map(esc).join(' · ');

  const eventRows = events.map((e) => `<tr>
    <td class="when">${esc(fmtWhen(e.at))}</td><td class="name">${esc(ACTION[e.name] || e.name)}</td>
    <td class="page">${esc(e.value || '—')}</td><td class="page">${esc(e.page || '—')}</td></tr>`).join('');

  return page(d.company || 'Organisation', `<div class="wrap">
    ${brandHtml}
    ${navHtml('/visitors', days === 30 ? 28 : days)}
    ${(setStamp(Date.now(), 'live'), takeStamp())}
    <div class="top">
      <div><h1>${esc(d.company)}</h1><p class="lede">${tags} ${facts}</p></div>
      <div class="tools">${back}</div>
    </div>
    <section class="tiles">
      <div class="card"><p class="label">Visits</p><div class="big">${num(s.sessions)}</div><p class="sub">On ${num(s.days_seen)} ${Number(s.days_seen) === 1 ? 'day' : 'days'}</p></div>
      <div class="card"><p class="label">Page views</p><div class="big">${num(s.page_views)}</div><p class="sub">${num(s.pages)} different pages</p></div>
      <div class="card"><p class="label">Visitors</p><div class="big">${num(s.visitors)}</div><p class="sub">Distinct network addresses</p></div>
      <div class="card"><p class="label">Time on site</p><div class="big">${Number(s.total_seconds) > 0 ? fmtDur(s.total_seconds) : '—'}</div><p class="sub">Active time, all visits</p></div>
      <div class="card"><p class="label">Key actions</p><div class="big">${num(events.length)}</div><p class="sub">Clicks, downloads and forms</p></div>
      <div class="card"><p class="label">Last seen</p><div class="big small">${esc(fmtWhen(s.last_seen))}</div><p class="sub">First seen ${esc(fmtWhen(s.first_seen))}</p></div>
    </section>
    ${peopleCard(d, days)}
    <section class="card"><h2>Key actions</h2>
      <p class="note">What this organisation clicked, downloaded or submitted.</p>
      ${events.length ? `<div class="scroll"><table><thead><tr><th>When</th><th>Action</th><th>Detail</th><th>On page</th></tr></thead><tbody>${eventRows}</tbody></table></div>` : '<p class="empty">No key actions yet.</p>'}
    </section>
    <div class="top"><div><h2>Visitor journeys</h2><p class="note">Each visitor from this organisation, visit by visit, with pages in the order they were viewed and what was done on each. Times are Dubai time.</p></div></div>
    ${journeysHtml((journeys && journeys.visitors) || [], d.site, days, true)}</div>`);
}

const visitorLink = (id, site, days) => `/visitors/visitor?id=${encodeURIComponent(id)}&site=${encodeURIComponent(site)}&days=${days}`;
const letter = (i) => (i < 26 ? String.fromCharCode(65 + i) : `${i + 1}`);

// Visitor -> visits -> pages in order, with the actions taken on each page
function journeysHtml(visitors, site, days, linkVisitors) {
  if (!visitors.length) return '<p class="empty">No visits in this period.</p>';
  return visitors.map((v, i) => {
    const title = `Visitor ${letter(i)}`;
    const facts = [v.device, place(v.city, v.country), `${num(v.visits)} ${Number(v.visits) === 1 ? 'visit' : 'visits'}`, `${num(v.views)} ${Number(v.views) === 1 ? 'page view' : 'page views'}`, Number(v.seconds) > 0 ? `${fmtDur(v.seconds)} on site` : null]
      .filter((x) => x && x !== '—').map(esc).join(' · ');
    const sessions = (v.sessions || []).map((se) => {
      const src = [se.channel, se.campaign].filter(Boolean).join(' · ');
      const head = [fmtWhen(se.started), src, `${num(se.views)} ${Number(se.views) === 1 ? 'page' : 'pages'}`, Number(se.seconds) > 0 ? fmtDur(se.seconds) : null]
        .filter(Boolean).map(esc).join(' · ');
      const steps = (se.steps || []).map((st, n) => {
        const acts = (st.actions || []).map((a) => `<span class="act">${esc(ACTION[a.name] || a.name)}${a.value ? `: ${esc(a.value)}` : ''}</span>`).join('');
        return `<li><span class="n">${n + 1}</span><span class="when">${esc(fmtTime(st.seen))}</span>
          <span class="page">${esc(st.page)}${acts ? `<span class="acts">${acts}</span>` : ''}</span>
          <span class="r">${fmtDur(st.seconds)}</span><span class="r dim">${fmtPct(st.scroll)}</span></li>`;
      }).join('');
      return `<div class="visit"><p class="visit-head">${head}</p>
        <ol class="steps"><li class="steps-head"><span></span><span>Time</span><span>Page and actions</span><span class="r">Time on page</span><span class="r">Scrolled</span></li>${steps}</ol></div>`;
    }).join('');
    return `<section class="card"><h2>${linkVisitors ? `<a href="${visitorLink(v.visitor, site, days)}">${title}</a>` : title}</h2>
      <p class="note">${facts}</p>${sessions}</section>`;
  }).join('');
}

function visitorPage(journeys, days, error) {
  const j = journeys || {};
  const visitors = j.visitors || [];
  const back = `<a class="pill" href="/visitors?days=${days}">Back to website visitors</a>`;
  const who = j.company
    ? `From <a href="${orgLink({ company: j.company, site: j.site }, days)}">${esc(j.company)}</a>`
    : `Not tied to an organisation${j.kind ? ` (${esc(KIND[j.kind] || j.kind)})` : ''}`;
  return page('Visitor journey', `<div class="wrap">${brandHtml}
    ${navHtml('/visitors', days === 30 ? 28 : days)}
    ${(setStamp(Date.now(), 'live'), takeStamp())}
    <div class="top"><div><h1>Visitor journey</h1><p class="lede">${error ? '' : who}. A visitor is recognised by network address, so people sharing one connection appear as one.</p></div><div class="tools">${back}</div></div>
    ${error ? `<section class="card"><p class="error" role="alert">The data couldn't be loaded: ${esc(error)}</p></section>` : journeysHtml(visitors, j.site, days, false)}</div>`);
}

async function fetchReport(days, extra) {
  const url = new URL(REPORT_URL);
  url.searchParams.set('days', String(days));
  for (const [k, v] of Object.entries(extra || {})) url.searchParams.set(k, v);
  const res = await fetch(url, { headers: { 'x-report-key': REPORT_KEY }, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`the data service answered ${res.status}`);
  return res.json();
}


// Small enhancements; every page works without this script
const APP_JS = `(() => {
  'use strict';
  let saved = null; try { saved = localStorage.getItem('calm'); } catch (e) { /* storage can be unavailable */ }
  const calm = matchMedia('(prefers-reduced-motion: reduce)').matches || saved === '1';
  if (calm) document.documentElement.classList.add('calm');
  // A row or card can be hidden by more than one control; it shows only when none of them hides it
  const flag = (el, key, hide) => { const set = new Set((el.dataset.hid || '').split(' ').filter(Boolean)); if (hide) set.add(key); else set.delete(key); el.dataset.hid = [...set].join(' '); el.hidden = set.size > 0; };
  document.querySelectorAll('input[data-toggle]').forEach((input) => {
    const kind = input.dataset.toggle;
    if (kind === 'calm') {
      input.checked = saved === '1';
      input.addEventListener('change', () => { try { localStorage.setItem('calm', input.checked ? '1' : '0'); } catch (e) { /* ignore */ } document.documentElement.classList.toggle('calm', input.checked); if (!input.checked) location.reload(); });
    } else if (kind === 'active-ads') {
      input.addEventListener('change', () => document.querySelectorAll('.ad[data-active]').forEach((ad) => flag(ad, 'active', input.checked && ad.dataset.active !== '1')));
    } else if (kind === 'top10') {
      const card = input.closest('.card'), table = card && card.querySelector('table');
      if (!table) return;
      const col = Array.from(table.tHead.rows[0].cells).findIndex((c) => c.textContent.trim() === input.dataset.col);
      const max = Number(input.dataset.max);
      input.addEventListener('change', () => Array.from(table.tBodies[0].rows).forEach((r) => { const v = parseInt(r.cells[col].textContent.replace(/,/g, ''), 10); flag(r, 'top', input.checked && !(v <= max)); }));
    }
  });
  // Expanding search above any long table
  document.querySelectorAll('.scroll > table').forEach((table, i) => {
    const rows = Array.from(table.tBodies[0] ? table.tBodies[0].rows : []);
    if (rows.length < 13) return;
    const box = document.createElement('div'); box.className = 'finder';
    const input = document.createElement('input'); input.type = 'search'; input.id = 'find' + i;
    input.placeholder = 'Filter these ' + rows.length + ' rows'; input.setAttribute('aria-label', 'Filter the rows of this table'); input.autocomplete = 'off';
    const out = document.createElement('output'); out.setAttribute('for', input.id); out.setAttribute('aria-live', 'polite');
    box.append(input, out); table.parentNode.before(box);
    const text = rows.map((r) => r.textContent.toLowerCase());
    input.addEventListener('input', () => {
      const q = input.value.trim().toLowerCase(); let shown = 0;
      rows.forEach((r, n) => { const ok = !q || text[n].includes(q); flag(r, 'find', !ok); if (ok) shown++; });
      out.textContent = q ? shown + ' of ' + rows.length + ' rows' : '';
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Escape') { input.value = ''; input.dispatchEvent(new Event('input')); input.blur(); } });
  });
  // Light follows the pointer across glass panels; tiles tilt toward it
  const fine = matchMedia('(hover: hover) and (pointer: fine)').matches;
  if (fine) {
    document.querySelectorAll('.card, .ad').forEach((el) => {
      const tilt = !calm && el.parentElement && el.parentElement.classList.contains('tiles');
      el.addEventListener('pointermove', (e) => {
        const b = el.getBoundingClientRect();
        const px = (e.clientX - b.left) / b.width, py = (e.clientY - b.top) / b.height;
        el.style.setProperty('--mx', (px * 100).toFixed(1) + '%');
        el.style.setProperty('--my', (py * 100).toFixed(1) + '%');
        if (tilt) { el.style.setProperty('--ry', ((px - 0.5) * 7).toFixed(2) + 'deg'); el.style.setProperty('--rx', ((0.5 - py) * 7).toFixed(2) + 'deg'); }
      });
      el.addEventListener('pointerleave', () => { el.style.removeProperty('--rx'); el.style.removeProperty('--ry'); });
    });
  }
  // The background drifts with the page and the tab bar turns to glass once it sticks
  const nav = document.querySelector('.wrap:not(#sk) .nav.main');
  let ticking = false;
  const onScroll = () => {
    ticking = false;
    if (!calm) document.documentElement.style.setProperty('--sy', String(Math.round(scrollY)));
    if (nav) nav.classList.toggle('stuck', nav.getBoundingClientRect().top <= 12 && scrollY > 40);
  };
  addEventListener('scroll', () => { if (!ticking) { ticking = true; requestAnimationFrame(onScroll); } }, { passive: true });
  onScroll();
  // Sections below the fold settle into place as they scroll into view
  if (!calm && 'IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => entries.forEach((en) => { if (en.isIntersecting) { en.target.classList.add('in'); io.unobserve(en.target); } }), { rootMargin: '0px 0px -8% 0px', threshold: 0.05 });
    document.querySelectorAll('.wrap:not(#sk) > *, .ads > .ad, .two > .card').forEach((el) => {
      if (el.getBoundingClientRect().top > innerHeight * 0.92 && !el.querySelector('.reveal') && !el.closest('.reveal')) { el.classList.add('reveal'); io.observe(el); }
    });
  }
  // Headline numbers count up once
  if (!calm) {
    document.querySelectorAll('.tiles .big').forEach((el) => {
      const m = /^([^\\d]*)(\\d[\\d,]*)(\\.\\d+)?(.*)$/.exec(el.textContent.trim());
      if (!m || el.children.length) return;
      const target = parseFloat((m[2] + (m[3] || '')).replace(/,/g, ''));
      if (!isFinite(target) || target === 0) return;
      const places = m[3] ? m[3].length - 1 : 0, final = el.textContent, start = performance.now(), dur = 700;
      const step = (now) => {
        const t = Math.min(1, (now - start) / dur), eased = 1 - Math.pow(1 - t, 3);
        if (t >= 1) { el.textContent = final; return; }
        el.textContent = m[1] + (target * eased).toLocaleString('en-GB', { minimumFractionDigits: places, maximumFractionDigits: places }) + m[4];
        requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }
  // Charts: move across to read each day
  document.querySelectorAll('.chartbox').forEach((box) => {
    let pts; try { pts = JSON.parse(box.dataset.pts || '[]'); } catch (e) { return; }
    const svg = box.querySelector('svg'), probe = box.querySelector('.probe'), tip = box.querySelector('.tip');
    if (!pts.length || !svg || !probe || !tip) return;
    const line = probe.querySelector('line'), dot = probe.querySelector('circle');
    const show = (clientX) => {
      const r = svg.getBoundingClientRect(), scale = r.width / 720, vx = (clientX - r.left) / scale;
      let best = pts[0]; for (const p of pts) if (Math.abs(p.x - vx) < Math.abs(best.x - vx)) best = p;
      line.setAttribute('x1', best.x); line.setAttribute('x2', best.x); dot.setAttribute('cx', best.x); dot.setAttribute('cy', best.y);
      probe.setAttribute('visibility', 'visible');
      tip.hidden = false; tip.textContent = '';
      const b = document.createElement('b'); b.textContent = best.v; tip.append(best.d + ' · ', b);
      const w = tip.offsetWidth, left = Math.max(0, Math.min(r.width - w, best.x * scale - w / 2));
      tip.style.transform = 'translate(' + left.toFixed(0) + 'px,' + Math.max(0, best.y * scale - 44).toFixed(0) + 'px)';
    };
    box.addEventListener('pointermove', (e) => show(e.clientX));
    box.addEventListener('pointerdown', (e) => show(e.clientX));
    box.addEventListener('pointerleave', () => { probe.setAttribute('visibility', 'hidden'); tip.hidden = true; });
  });
  // Buttons lean a little toward the pointer
  if (!calm && matchMedia('(hover: hover) and (pointer: fine)').matches) {
    document.querySelectorAll('.pill').forEach((el) => {
      el.addEventListener('pointermove', (e) => {
        const b = el.getBoundingClientRect();
        const x = (e.clientX - b.left - b.width / 2) / b.width, y = (e.clientY - b.top - b.height / 2) / b.height;
        el.style.transform = 'translate(' + (x * 6).toFixed(1) + 'px,' + (y * 4 - 1).toFixed(1) + 'px)';
      });
      const reset = () => { el.style.transform = ''; };
      el.addEventListener('pointerleave', reset); el.addEventListener('pointerdown', reset);
    });
  }
})();`;

// ---------- server ----------

const ROUTES = { '/ga4': ['ga4', ga4Page], '/search-console': ['gsc', gscPage], '/google-ads': ['ads', adsPage], '/meta-ads': ['meta', metaPage] };

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    if (url.pathname === '/healthz') return send(res, 200, 'ok', { 'content-type': 'text/plain' });
    if (url.pathname === '/app.js') return send(res, 200, APP_JS, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=300' });
    const missing = [!PASSWORD && 'DASHBOARD_PASSWORD', !WINDSOR_KEY && 'WINDSOR_API_KEY'].filter(Boolean);
    if (missing.length) return send(res, 503, setupPage(missing));

    if (url.pathname === '/login' && req.method === 'GET') return send(res, 200, loginPage(''));
    if (url.pathname === '/login' && req.method === 'POST') {
      if (tooManyAttempts(ip)) return send(res, 429, loginPage('Too many attempts. Try again in 15 minutes.'));
      const form = new URLSearchParams(await readBody(req));
      if (!safeEqual(form.get('password') || '', PASSWORD)) {
        noteAttempt(ip);
        return send(res, 401, loginPage('That password is not right.'));
      }
      return redirect(res, '/', { 'set-cookie': `rv_session=${makeSession()}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_HOURS * 3600}${secure}` });
    }
    if (url.pathname === '/logout' && req.method === 'POST') {
      return redirect(res, '/login', { 'set-cookie': `rv_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}` });
    }
    if (!validSession(req.headers.cookie)) return redirect(res, '/login');
    if (url.pathname === '/visitors/people' && req.method === 'POST') {
      if (!CRUSTDATA_KEY) return redirect(res, '/visitors');
      const form = new URLSearchParams(await readBody(req));
      const name = (form.get('name') || '').slice(0, 200); const site = (form.get('site') || '').slice(0, 200);
      const d = VPERIODS.includes(Number(form.get('days'))) ? Number(form.get('days')) : 30;
      if (!name || !site) return redirect(res, '/visitors');
      let got;
      try { got = await findPeople(name); } catch (e) { console.error(`[people] ${e.message}`); got = { company: null, people: [], error: e.message }; }
      peopleCache.set(peopleKey(name, site), { ...got, at: Date.now() });
      if (peopleCache.size > 200) peopleCache.delete(peopleCache.keys().next().value);
      return redirect(res, `/visitors/org?name=${encodeURIComponent(name)}&site=${encodeURIComponent(site)}&days=${d}#people`);
    }
    if (req.method !== 'GET') return send(res, 405, page('Not allowed', '<div class="wrap"><p>Not allowed.</p></div>'));

    const days = PERIODS.includes(Number(url.searchParams.get('days'))) ? Number(url.searchParams.get('days')) : 28;
    const client = CLIENTS.prezlab;
    const r = ranges(days);
    if (url.pathname === '/') {
      return streamPage(res, '/', days, `Marketing overview · ${client.name}`, async () => {
        const vd = days === 28 ? 30 : days;
        const visitorsLoad = REPORT_URL && REPORT_KEY ? fetchReport(vd).then((data) => ({ ok: true, data, days: vd })).catch((e) => { console.error(`[visitors] ${e.message}`); return { ok: false, error: 'the visitor data could not be reached' }; }) : null;
        const [ga4, gsc, ads, meta, seo, visitors] = await Promise.all([...['ga4', 'gsc', 'ads', 'meta'].map((s) => safe(s, client, r)), SEO_URL && SEO_KEY ? seoReport() : null, visitorsLoad]);
        setStamp(Math.min(ga4.at, gsc.at, ads.at, meta.at));
        return overviewPage(days, client, { ga4, gsc, ads, meta, seo, visitors });
      });
    }
    if (url.pathname.startsWith('/visitors')) {
      if (!REPORT_URL || !REPORT_KEY) return send(res, 503, setupPage(['REPORT_URL', 'REPORT_KEY']));
      const asked = Number(url.searchParams.get('days'));
      const vdays = VPERIODS.includes(asked) ? asked : asked === 28 ? 30 : 30;
      const site = (url.searchParams.get('site') || '').slice(0, 200);
      if (url.pathname === '/visitors') {
        return streamPage(res, '/visitors', vdays === 30 ? 28 : vdays, `Website visitors · ${client.name}`, async () => {
          try {
            const [report, recent] = await Promise.all([fetchReport(vdays), fetchReport(vdays, { view: 'recent' })]);
            return dashboardPage(report, recent, vdays, null);
          } catch (e) { console.error(`[visitors] ${e.message}`); return dashboardPage(null, null, vdays, 'the visitor data could not be reached'); }
        });
      }
      if (url.pathname === '/visitors/visitor') {
        const id = (url.searchParams.get('id') || '').slice(0, 100);
        if (!/^[a-f0-9]{16,64}$/.test(id) || !site) return redirect(res, '/visitors');
        try { return send(res, 200, visitorPage(await fetchReport(vdays, { view: 'journeys', visitor: id, site }), vdays, null)); } catch (e) { console.error(`[visitors] ${e.message}`); return send(res, 502, visitorPage(null, vdays, 'the visitor data could not be reached')); }
      }
      if (url.pathname === '/visitors/org') {
        const name = (url.searchParams.get('name') || '').slice(0, 200);
        if (!name || !site) return redirect(res, '/visitors');
        try {
          const [detail, all, journeys] = await Promise.all([fetchReport(vdays, { org: name, site }), fetchReport(vdays), fetchReport(vdays, { view: 'journeys', org: name, site })]);
          const listed = (all.companies || []).find((c) => c.company === name && c.site === site) || null;
          PEOPLE = peopleCache.get(peopleKey(name, site)) || null;
          return send(res, 200, orgPage(detail, listed, journeys, vdays, null));
        } catch (e) { console.error(`[visitors] ${e.message}`); return send(res, 502, orgPage(null, null, null, vdays, 'the visitor data could not be reached')); }
      }
      return redirect(res, '/visitors');
    }
    const docTab = DOCS.find((x) => url.pathname === x.path || url.pathname === `${x.path}/doc`);
    if (docTab && url.pathname.endsWith('/doc')) {
      if (!docTab.html) return send(res, 404, page('Not found', '<div class="wrap"><p>Not found.</p></div>'));
      return send(res, 200, docTab.html, { 'content-security-policy': docTab.csp, 'x-frame-options': 'SAMEORIGIN' });
    }
    if (docTab) {
      STAMP = `<p class="stamp"><span class="dot" aria-hidden="true"></span>${esc(docTab.dated[2])} <time datetime="${docTab.dated[0]}">${esc(docTab.dated[1])}</time> · A fixed document, shown as written; it does not update</p>`;
      const body = docTab.html
        ? `<p class="note"><a href="${docTab.path}/doc" target="_blank" rel="noopener">Open in its own tab</a></p><iframe class="docframe" allow="clipboard-write" src="${docTab.path}/doc" title="${esc(docTab.title)}"></iframe>`
        : '<div class="card"><p class="empty">This document is not set up on this server yet.</p></div>';
      return send(res, 200, shell(docTab.path, days, client, docTab.nav, docTab.lede, body, true));
    }
    if (url.pathname === '/competitor-ads') {
      if (!SEO_URL || !SEO_KEY) return send(res, 503, setupPage(['SEO_URL', 'SEO_KEY']));
      return streamPage(res, '/competitor-ads', days, `Competitor ads · ${client.name}`, async () => { const rep = await seoReport(); setStamp(rep.ok && rep.data.ads_checked_at, 'monthly'); return competitorAdsPage(days, client, rep); });
    }
    if (url.pathname === '/rankings' || url.pathname === '/chatgpt') {
      if (!SEO_URL || !SEO_KEY) return send(res, 503, setupPage(['SEO_URL', 'SEO_KEY']));
      const market = MARKET_NAMES[url.searchParams.get('market')] ? url.searchParams.get('market') : 'all';
      const render = url.pathname === '/rankings' ? rankingsPage : promptsPage;
      return streamPage(res, url.pathname, days, `${url.pathname === '/rankings' ? 'Keyword rankings' : 'ChatGPT prompts'} · ${client.name}`, async () => { const rep = await seoReport(); setStamp(rep.ok && (url.pathname === '/rankings' ? rep.data.rank_checked_at : rep.data.prompt_checked_at), 'monthly'); return render(days, client, rep, market); });
    }
    const route = ROUTES[url.pathname];
    if (route) return streamPage(res, url.pathname, days, `${NAV.find((x) => x[0] === url.pathname)[1]} · ${client.name}`, async () => { const got = await safe(route[0], client, r); setStamp(got.at); return route[1](days, client, got); });
    return send(res, 404, page('Not found', '<div class="wrap"><div class="card"><h1>Not found</h1><p class="lede"><a href="/">Back to the overview</a></p></div></div>'));
  } catch (e) {
    console.error(e && e.message);
    return send(res, 500, page('Something went wrong', '<div class="wrap"><div class="card"><h1>Something went wrong</h1><p class="lede">Please try again in a minute.</p></div></div>'));
  }
});
server.listen(PORT, () => { console.log(`Marketing reports listening on ${PORT}`); seedSeo(); });
