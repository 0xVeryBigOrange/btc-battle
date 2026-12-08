#!/usr/bin/env node
// Crypto War 在线检查（只读）：站点页面、静态资源、三家交易所 BTC 行情、Supabase 评论 REST 读取、无头浏览器冒烟。
// 不写任何数据：对 Supabase 只发 GET。每项失败会重试，避免偶发抖动误报。
// 输出：Markdown 报告写到 $REPORT_FILE（默认 health-report.md）；全部通过退出码 0，否则 1。
import { writeFileSync, existsSync, readFileSync } from 'node:fs';

const SITE = (process.env.SITE_URL || 'https://0xverybigorange.github.io/btc-battle/').replace(/\/?$/, '/');
const SB_URL = 'https://gtdvykkdvpzsnhlqlgun.supabase.co';
const UA = 'CryptoWar-HealthCheck (+https://github.com/0xVeryBigOrange/btc-battle)';
const ATTEMPTS = 3;            // 每项最多尝试次数
const RETRY_DELAYS = [5000, 15000]; // 第 1、2 次失败后的等待
const TIMEOUT = 20000;
const REPORT_FILE = process.env.REPORT_FILE || 'health-report.md';
const SMOKE = process.env.SMOKE !== '0';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sbKeyFrom = (src) => (src.match(/SB_KEY\s*=\s*'([^']+)'/) || [])[1];

async function get(url, headers = {}) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, 'Cache-Control': 'no-cache', ...headers }, redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT) });
  const buf = Buffer.from(await r.arrayBuffer());
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return { status: r.status, buf, text: buf.toString('utf8'), type: r.headers.get('content-type') || '' };
}
const need = (cond, msg) => { if (!cond) throw new Error(msg); };
const num = (x) => { const n = Number(x); return Number.isFinite(n) && n > 0 ? n : null; };

// ---------- 页面 ----------
const mainMarkers = ['<html lang="zh-CN"', '<title>Crypto War · 多空战场', 'id="price"', 'id="battle"', 'id="chatList"', 'js/app.js'];
const enMarkers = ['<html lang="en"', '<title>Crypto War · Bulls vs Bears', 'og:locale" content="en_US"', 'go.js'];

async function checkPage(path, markers) {
  const r = await get(SITE + path);
  const missing = markers.filter((m) => !r.text.includes(m));
  need(!missing.length, `缺少页面标记：${missing.join(' , ')}`);
  return `HTTP ${r.status}，${(r.buf.length / 1024).toFixed(1)} KB，标记齐全`;
}

// ---------- 静态资源：从线上页面 / CSS / JS 模块里解析引用，版本号变化也不用改脚本 ----------
function refsFromHtml(html, base) {
  const out = [];
  for (const m of html.matchAll(/<(script|link)\b[^>]*?\b(?:src|href)="([^"]+)"[^>]*>/g)) {
    const tag = m[0], url = m[2];
    if (m[1] === 'link' && !/rel="(stylesheet|preload|manifest|icon|apple-touch-icon)"/.test(tag)) continue;
    if (/^https:\/\/fonts\.(googleapis|gstatic)\.com/.test(url)) continue; // 第三方字体，失败不影响功能
    out.push(new URL(url, base).href);
  }
  return out;
}
function refsFromCss(css, base) {
  return [...css.matchAll(/url\(\s*['"]?([^'")]+)['"]?\s*\)/g)].map((m) => m[1]).filter((u) => !u.startsWith('data:')).map((u) => new URL(u, base).href);
}
function refsFromJs(js, base) {
  const out = [];
  for (const m of js.matchAll(/(?:\bfrom|\bimport)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)) out.push(new URL(m[1], base).href);
  return out;
}
const kindOf = (url, type) => {
  const p = new URL(url).pathname;
  if (/\.m?js$/.test(p)) return 'js';
  if (/\.css$/.test(p)) return 'css';
  if (/\.html?$/.test(p) || p.endsWith('/')) return 'html';
  return type;
};

async function checkAssets() {
  const queue = [SITE, SITE + 'en/'];
  const seen = new Set(queue);
  const ok = [];
  const problems = [];
  while (queue.length) {
    const url = queue.shift();
    let r;
    try { r = await get(url); } catch (e) { problems.push(`${url} → ${e.message}`); continue; }
    const kind = kindOf(url, r.type);
    if (r.buf.length === 0) { problems.push(`${url} → 空文件`); continue; }
    if ((kind === 'js' || kind === 'css') && /^\s*<(!doctype|html)/i.test(r.text)) { problems.push(`${url} → 返回的是 HTML 而不是 ${kind}`); continue; }
    ok.push(url.replace(SITE, './'));
    let refs = [];
    if (kind === 'html') refs = refsFromHtml(r.text, url);
    else if (kind === 'css') refs = refsFromCss(r.text, url);
    else if (kind === 'js') refs = refsFromJs(r.text, url);
    else if (/\.webmanifest$/.test(new URL(url).pathname)) { try { refs = (JSON.parse(r.text).icons || []).map((i) => new URL(i.src, url).href); } catch { problems.push(`${url} → manifest 不是合法 JSON`); } }
    for (const ref of refs) {
      const clean = ref.split('#')[0];
      if (!seen.has(clean)) { seen.add(clean); queue.push(clean); }
    }
  }
  need(!problems.length, problems.join('；'));
  need(ok.some((u) => u.includes('js/app.js')) && ok.some((u) => u.includes('style.css')), '页面里没有找到 app.js / style.css 引用');
  return `${ok.length} 个文件全部 200：${ok.join('、')}`;
}

// ---------- 交易所 BTC 行情 ----------
async function checkBinance() {
  // GitHub 运行器在美国，api.binance.com 返回 451，所以用币安官方公开镜像 data-api.binance.vision
  const r = await get('https://data-api.binance.vision/api/v3/ticker/price?symbol=BTCUSDT');
  const j = JSON.parse(r.text); const p = num(j.price);
  need(j.symbol === 'BTCUSDT' && p, `返回异常：${r.text.slice(0, 120)}`);
  return `BTCUSDT ${p}`;
}
async function checkOkx() {
  const r = await get('https://www.okx.com/api/v5/market/ticker?instId=BTC-USDT');
  const j = JSON.parse(r.text); const p = num(j?.data?.[0]?.last);
  need(j.code === '0' && p, `返回异常：${r.text.slice(0, 120)}`);
  return `BTC-USDT ${p}`;
}
async function checkCoinbase() {
  const r = await get('https://api.exchange.coinbase.com/products/BTC-USD/ticker');
  const j = JSON.parse(r.text); const p = num(j.price);
  need(p, `返回异常：${r.text.slice(0, 120)}`);
  return `BTC-USD ${p}`;
}

// ---------- Supabase 评论（只读 GET） ----------
let sbKey = null;
async function checkSupabase() {
  if (!sbKey) {
    // 优先用线上 js/chat.js 里的公开 key（换 key 时不用改这里）；网站本身挂了就用仓库里的副本
    try { sbKey = sbKeyFrom((await get(SITE + 'js/chat.js')).text); } catch {}
    if (!sbKey) { try { sbKey = sbKeyFrom(readFileSync(new URL('../../js/chat.js', import.meta.url), 'utf8')); } catch {} }
    need(sbKey, '找不到公开的 Supabase key');
  }
  const r = await get(`${SB_URL}/rest/v1/comments?select=id,created_at&order=id.desc&limit=1`, { apikey: sbKey });
  const j = JSON.parse(r.text);
  need(Array.isArray(j), `返回的不是数组：${r.text.slice(0, 120)}`);
  return j.length ? `HTTP 200，最新评论 id ${j[0].id}` : 'HTTP 200，返回空数组';
}

// ---------- 无头浏览器冒烟 ----------
async function checkBrowser() {
  let chromium;
  try { ({ chromium } = await import('playwright-core')); } catch { throw new Error('playwright-core 未安装'); }
  const exe = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find((p) => p && existsSync(p));
  need(exe, '找不到 Chrome/Chromium');
  const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
  const notes = [];
  const problems = [];
  try {
    for (const [path, wantLang] of [['', 'zh-CN'], ['en/', 'en']]) {
      const ctx = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1280, height: 900 } });
      const pg = await ctx.newPage();
      const pageErrors = [];
      pg.on('pageerror', (e) => pageErrors.push(String(e.message || e).slice(0, 200)));
      try {
        await pg.goto(SITE + path, { waitUntil: 'load', timeout: 45000 });
        // 等价格出现、评论列表渲染出来（最多 40 秒）
        await pg.waitForFunction(() => /\d/.test(document.getElementById('price')?.textContent || ''), null, { timeout: 40000 }).catch(() => {});
        await pg.waitForFunction(() => document.querySelectorAll('#chatList .cm').length > 0, null, { timeout: 20000 }).catch(() => {});
        await pg.waitForTimeout(3000);
        const s = await pg.evaluate(() => ({
          price: document.getElementById('price')?.textContent || '',
          lang: document.documentElement.lang,
          battle: !!document.getElementById('battle'),
          comments: document.querySelectorAll('#chatList .cm').length,
          chatBox: !!document.getElementById('chatList'),
          url: location.href,
        }));
        const label = '/' + path;
        if (pageErrors.length) problems.push(`${label} 页面脚本报错：${pageErrors.join(' | ')}`);
        if (!/\d/.test(s.price)) problems.push(`${label} 价格一直没有显示（${JSON.stringify(s.price)}）`);
        if (!s.battle) problems.push(`${label} 找不到战场画布 #battle`);
        if (s.lang !== wantLang) problems.push(`${label} 语言是 ${s.lang}，应为 ${wantLang}`);
        if (path === 'en/' && !/[?&]lang=en\b/.test(s.url)) problems.push(`/en/ 没有跳转到英文版（停在 ${s.url}）`);
        if (!s.chatBox) problems.push(`${label} 找不到评论区 #chatList`);
        notes.push(`${label} 价格 ${s.price}，语言 ${s.lang}，评论区渲染 ${s.comments} 条，脚本报错 ${pageErrors.length} 个`);
      } finally { await ctx.close(); }
    }
  } finally { await browser.close(); }
  need(!problems.length, problems.join('；'));
  return notes.join('；');
}

// ---------- 运行 ----------
const checks = [
  ['主页面 /', () => checkPage('', mainMarkers)],
  ['英文分享页 /en/', () => checkPage('en/', enMarkers)],
  ['静态资源（JS / CSS / 字体 / 图标 / nav.js）', checkAssets],
  ['Binance（vision 镜像）BTC 行情', checkBinance],
  ['OKX BTC 行情', checkOkx],
  ['Coinbase BTC 行情', checkCoinbase],
  ['Supabase 评论读取（只读）', checkSupabase],
];
if (SMOKE) checks.push(['无头浏览器冒烟（中文首页 + /en/）', checkBrowser]);

const results = [];
for (const [name, fn] of checks) {
  const errors = [];
  let detail = null;
  for (let i = 1; i <= ATTEMPTS; i++) {
    try { detail = await fn(); break; } catch (e) {
      errors.push(`第 ${i} 次：${e.message || e}`);
      if (i < ATTEMPTS) await sleep(RETRY_DELAYS[i - 1] || 15000);
    }
  }
  const ok = detail != null;
  results.push({ name, ok, detail, errors });
  console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}${errors.length ? '\n   ' + errors.join('\n   ') : ''}`);
}

const failed = results.filter((r) => !r.ok);
const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
let md = `检查时间：${stamp}　结果：**${failed.length ? `❌ ${failed.length} 项失败` : '✅ 全部通过'}**（${results.length - failed.length}/${results.length}）\n\n`;
md += '| 检查项 | 结果 | 说明 |\n|---|---|---|\n';
for (const r of results) md += `| ${r.name} | ${r.ok ? '✅' : '❌'} | ${(r.ok ? (r.detail || '通过') + (r.errors.length ? `（重试 ${r.errors.length} 次后成功）` : '') : r.errors.join('<br>')).replace(/\|/g, '\\|')} |\n`;
writeFileSync(REPORT_FILE, md);
if (process.env.GITHUB_OUTPUT) writeFileSync(process.env.GITHUB_OUTPUT, `all_ok=${failed.length ? "false" : "true"}\n`, { flag: 'a' });
process.exit(failed.length ? 1 : 0);
