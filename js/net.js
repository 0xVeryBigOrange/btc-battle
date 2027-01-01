import { ls as store } from './store.js?v=012c2dd2';
// 网络请求 + Binance REST 限流保护
// Binance 按 IP 计权重（6000/分钟），超限返回 429，屡次超限会 418 封 IP。浏览器读不到 x-mbx-used-weight 响应头，
// 所以这里在本地按官方权重估算：每分钟最多用 2400（给同一 IP 的其它标签页留余量），收到 429/418 后整体暂停。
export async function fetchJson(url, ms = 8000) {
  const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const t = setTimeout(() => ctl && ctl.abort(), ms);
  // 超时覆盖整个请求（含读取响应体）：返回响应头后传输卡住时也能中止并重试，与评论区请求一致
  try {
    const r = await fetch(url, ctl ? { signal: ctl.signal } : {});
    if (!r.ok) { const e = new Error('HTTP ' + r.status); e.status = r.status; throw e; }
    return await r.json();
  } finally { clearTimeout(t); }
}

// 受限地区（美国等）api.binance.com / stream.binance.com 会返回 451（浏览器里表现为 CORS 失败），只有 binance.vision 能用。
// 记住“主域名不可用”6 小时：之后 REST 先走 vision、WebSocket 直接连 vision，不再每 4 秒白打一次主域名、开页也不用先等两次失败
export const BIN_MAIN = 'https://api.binance.com', BIN_VISION = 'https://data-api.binance.vision';
const GEO_KEY = 'cw_bin_geo', GEO_TTL = 6 * 3600e3;
let mainBad = (() => { try { const t = +store.getItem(GEO_KEY); return t > 0 && Date.now() - t < GEO_TTL; } catch { return false; } })();
let mainErrAt = 0;
export const binMainBlocked = () => mainBad;
/** 主域名可用（ok=true）/ 不可用（ok=false） */
export function binMarkMain(ok) {
  if (ok) { if (mainBad) { mainBad = false; store.removeItem(GEO_KEY); } }
  else if (!mainBad && navigator.onLine !== false) { mainBad = true; store.setItem(GEO_KEY, String(Date.now())); }
}
/** Binance REST 域名尝试顺序 */
export const binRestHosts = () => mainBad ? [BIN_VISION, BIN_MAIN] : [BIN_MAIN, BIN_VISION];

const BUDGET = 2400, WIN = 60000;
const used = []; // [时间, 权重]
let bannedUntil = 0;
function usedNow(now) { while (used.length && now - used[0][0] > WIN) used.shift(); let s = 0; for (const x of used) s += x[1]; return s; }
/** 本地估算的剩余权重是否够用（不够就别发，避免触发 429/418） */
export function binCanSpend(w) { const now = Date.now(); return now >= bannedUntil && usedNow(now) + w <= BUDGET; }
export const binBlockedFor = () => Math.max(0, bannedUntil - Date.now());
/** 带权重记账的 Binance REST 请求；额度不够或处于暂停期直接抛错（调用方降级 / 稍后重试） */
export async function binFetch(url, weight, ms) {
  if (!binCanSpend(weight)) { const e = new Error('rate-budget'); e.rate = true; throw e; }
  used.push([Date.now(), weight]);
  const main = url.startsWith(BIN_MAIN + '/');
  try {
    const j = await fetchJson(url, ms);
    // 主域名成功 → 清除标记；主域名刚失败、vision 紧接着成功 → 才记为不可用（偶发断网不会误判）
    if (main) binMarkMain(true); else if (Date.now() - mainErrAt < 20000) binMarkMain(false);
    return j;
  } catch (e) {
    // 451 / 403（地区限制）或被拦成网络错误（451 响应不带 CORS 头）；超时不算
    if (main && (e.status === 451 || e.status === 403 || (e.status == null && e.name !== 'AbortError'))) mainErrAt = Date.now();
    if (e.status === 429 || e.status === 418) {
      bannedUntil = Date.now() + (e.status === 418 ? 300000 : 60000); e.rate = true;
      console.warn(`Binance REST ${e.status}，暂停 ${e.status === 418 ? 300 : 60} 秒`);
    }
    throw e;
  }
}
