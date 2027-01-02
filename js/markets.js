import { fetchJson, binFetch, binRestHosts } from './net.js?v=cedbf7f8';
import { ls as store } from './store.js?v=cedbf7f8';
// 币种宇宙：Binance（USDT 现货）为主，OKX（USDT 现货）、Coinbase（USD）补充；本地缓存 + 24h 行情排序
const UKEY = 'cw_univ_v2', UTTL = 12 * 3600e3;

async function binJson(path, ms, w) {
  let err; for (const h of binRestHosts()) { try { return await binFetch(h + path, w, ms); } catch (e) { err = e; if (e.rate) break; } }
  throw err;
}
const dec = (s) => { s = String(s); if (/e-/i.test(s)) return +s.split(/e-/i)[1]; const i = s.indexOf('.'); return i < 0 ? 0 : s.slice(i + 1).replace(/0+$/, '').length; };

// 固定的 BTC / ETH（无需等待列表即可秒开）
export const PRESET = {
  btc: { id: 'btc', base: 'BTC', binance: 'BTCUSDT', okx: 'BTC-USDT', coinbase: 'BTC-USD', dp: 2, qdp: 5 },
  eth: { id: 'eth', base: 'ETH', binance: 'ETHUSDT', okx: 'ETH-USDT', coinbase: 'ETH-USD', dp: 2, qdp: 4 },
};
// 常用名称 / 中文名 → 代码（搜索别名）
const ALIAS = {
  bitcoin: 'btc', 比特币: 'btc', 大饼: 'btc', ethereum: 'eth', 以太坊: 'eth', 以太: 'eth', 二饼: 'eth', solana: 'sol', 索拉纳: 'sol',
  binance: 'bnb', 币安币: 'bnb', ripple: 'xrp', 瑞波: 'xrp', dogecoin: 'doge', 狗狗币: 'doge', 狗币: 'doge', cardano: 'ada', 艾达币: 'ada',
  tron: 'trx', 波场: 'trx', toncoin: 'ton', chainlink: 'link', polkadot: 'dot', 波卡: 'dot', litecoin: 'ltc', 莱特币: 'ltc',
  avalanche: 'avax', shiba: 'shib', 柴犬币: 'shib', pepe: 'pepe', 佩佩: 'pepe', sui: 'sui', aptos: 'apt', arbitrum: 'arb', optimism: 'op',
  uniswap: 'uni', near: 'near', filecoin: 'fil', 文件币: 'fil', ethereumclassic: 'etc', 以太经典: 'etc', bitcoincash: 'bch', 比特现金: 'bch',
  stellar: 'xlm', 恒星币: 'xlm', cosmos: 'atom', 阿童木: 'atom', worldcoin: 'wld', bonk: 'bonk', dogwifhat: 'wif', trump: 'trump', 川普币: 'trump',
  okb: 'okb', 欧易: 'okb', polygon: 'pol', matic: 'pol', hyperliquid: 'hype', ondo: 'ondo', ethena: 'ena', render: 'render', fetch: 'fet',
};

export const universe = new Map(); // id → market
let univPromise = null;
export function loadUniverse(force = false) {
  if (univPromise && !force) return univPromise;
  const p = univPromise = (async () => {
    try { store.removeItem('cw_univ_v1'); } catch {} // 旧版缓存（含股票代币）
    try {
      const c = JSON.parse(store.getItem(UKEY) || 'null');
      const age = c ? Date.now() - c.t : Infinity;
      if (!force && c && age < UTTL && c.d && c.d.length > 50) {
        ingest(c.d);
        if (age > UTTL / 2) refreshUniverse().catch(() => {});
        return universe;
      }
    } catch {}
    try { await refreshUniverse(); return universe; }
    catch (e) { if (univPromise === p) univPromise = null; throw e; }
  })();
  return p;
}
async function refreshUniverse() {
  const [b, o, cb] = await Promise.allSettled([
    binJson('/api/v3/exchangeInfo?symbolStatus=TRADING&showPermissionSets=false', 12000, 20),
    // OKX 有时 HTTP 200 也返回错误码：按失败处理，不能把缺了 OKX 的列表缓存 12 小时
    fetchJson('https://www.okx.com/api/v5/public/instruments?instType=SPOT', 10000).then(j => {
      if (!j || !Array.isArray(j.data) || (j.code != null && String(j.code) !== '0')) throw new Error('okx instruments');
      return j;
    }),
    fetchJson('https://api.exchange.coinbase.com/products', 10000).then(j => {
      if (!Array.isArray(j)) throw new Error('coinbase products');
      return j;
    }),
  ]);
  const rows = new Map(); // base → [base, binSym, okxSym, cbSym, dp, qdp]
  const get = (base) => { let r = rows.get(base); if (!r) rows.set(base, r = [base, '', '', '', -1, -1]); return r; };
  // 上一次的币种列表：某家交易所临时失败时，沿用它上次的数据
  let prevCache = null;
  try { prevCache = JSON.parse(store.getItem(UKEY) || 'null'); } catch {}
  const prev = prevCache && Array.isArray(prevCache.d) && prevCache.d.length ? prevCache.d.filter(r => Array.isArray(r) && typeof r[0] === 'string')
    : [...universe.values()].map(m => [m.base, m.binance || '', m.okx || '', m.coinbase || '', m.dp, m.qdp]);
  const prevByBase = new Map(prev.map(r => [r[0], r]));
  const savedStk = prevCache && Array.isArray(prevCache.stk) ? prevCache.stk : null;

  // 股票代币：OKX 有分类字段（instCategory 3，如 XAAPL）；Binance 没有，但同一批股票在 Binance 叫 AAPLB、TSLAB……
  // 用 OKX 的股票清单反推，Binance 上“股票代码 + B”的也不进列表
  const stk = new Set();
  if (o.status === 'fulfilled') {
    for (const i of o.value.data || []) if (String(i.instCategory) === '3' && /^X/.test(i.baseCcy)) stk.add(i.baseCcy.slice(1));
  } else if (savedStk) for (const x of savedStk) stk.add(x);
  if (b.status === 'fulfilled') for (const s of b.value.symbols) {
    if (s.quoteAsset !== 'USDT' || s.status !== 'TRADING' || s.isSpotTradingAllowed === false) continue;
    if (/B$/.test(s.baseAsset) && stk.has(s.baseAsset.slice(0, -1))) continue;
    // 旧缓存没保存股票清单：OKX 失败时，暂不加入上次列表里没有的 B 结尾币种（可能是已排除的股票代币），下次成功刷新再补上
    if (o.status !== 'fulfilled' && !savedStk && prev.length && /B$/.test(s.baseAsset) && !prevByBase.has(s.baseAsset)) continue;
    const r = get(s.baseAsset), pf = s.filters.find(f => f.filterType === 'PRICE_FILTER'), lf = s.filters.find(f => f.filterType === 'LOT_SIZE');
    r[1] = s.symbol; r[4] = pf ? dec(pf.tickSize) : 4; r[5] = lf ? dec(lf.stepSize) : 4;
  }
  if (o.status === 'fulfilled') for (const i of o.value.data || []) {
    // instCategory 3 = OKX 股票代币（xAAPL、xTSLA 等美股映射），不是加密货币，不进币种列表
    if (i.quoteCcy !== 'USDT' || i.state !== 'live' || String(i.instCategory) === '3') continue;
    const r = get(i.baseCcy); r[2] = i.instId; if (r[4] < 0) { r[4] = dec(i.tickSz); r[5] = dec(i.lotSz); }
  }
  if (cb.status === 'fulfilled' && Array.isArray(cb.value)) for (const p of cb.value) {
    if (p.quote_currency !== 'USD' || p.status !== 'online' || p.trading_disabled) continue;
    const r = get(p.base_currency); r[3] = p.id; if (r[4] < 0) { r[4] = dec(p.quote_increment); r[5] = dec(p.base_increment); }
  }
  const partial = [b, o, cb].some(x => x.status !== 'fulfilled');
  // 单家交易所临时失败不能清掉它已有的交易对：保留该交易所上次的数据；成功刷新的交易所仍以最新数据为准（可移除已下架的交易对）
  // 三家全部失败，或本次拿到的列表过少：保留原来的失败/重试行为
  if (partial && prev.length && rows.size >= 50) {
    const results = [b, o, cb];
    for (const old of prev) {
      const keep = results.map((x, i) => x.status !== 'fulfilled' && old[i + 1]);
      if (!keep.some(Boolean)) continue;
      const r = get(old[0]);
      keep.forEach((v, i) => { if (v) r[i + 1] = old[i + 1]; });
      // 精度取优先级最高的交易所：Binance → OKX → Coinbase
      const pi = [0, 1, 2].find(i => r[i + 1]);
      if (pi != null && keep[pi]) {
        const oi = [0, 1, 2].find(i => old[i + 1]);
        if (oi === pi || r[4] < 0) { r[4] = old[4]; r[5] = old[5]; }
      }
    }
  }
  const d = [...rows.values()];
  if (d.length < 50) { if (!universe.size) throw new Error('universe'); return; }
  ingest(d);
  // 有交易所请求失败（临时故障 / 限流）时只缓存 30 分钟，避免半残的列表（比如缺了 Binance）被用上 12 小时
  const saved = { t: partial ? Date.now() - UTTL + 30 * 60e3 : Date.now(), d };
  if (o.status === 'fulfilled' || savedStk) saved.stk = [...stk];
  try { store.setItem(UKEY, JSON.stringify(saved)); } catch {}
}
function ingest(d) {
  // 与最新列表同步：已从三家交易所全部下架的币不再留在搜索结果里（失败交易所的币已在上面保留）
  // 当前正在看的市场对象不受影响，收藏也仍保存在本机
  const ids = new Set(d.map(r => r[0].toLowerCase()));
  for (const id of universe.keys()) if (!ids.has(id)) universe.delete(id);
  for (const [base, bs, os, cs, dp, qdp] of d) {
    const id = base.toLowerCase();
    const old = universe.get(id) || {};
    universe.set(id, Object.assign(old, { id, base, binance: bs || null, okx: os || null, coinbase: cs || null, dp: Math.max(0, dp), qdp: Math.max(0, qdp) }));
  }
  // 预设币的精度与交易所一致
  for (const id of Object.keys(PRESET)) if (universe.has(id)) Object.assign(PRESET[id], { dp: universe.get(id).dp, qdp: universe.get(id).qdp });
}
export function primarySource(m) { return m.binance ? 'binance' : m.okx ? 'okx' : 'coinbase'; }

// 24h 行情（价格 / 涨跌 / 成交额 USD），60 秒内不重复请求
let tickAt = 0, tickPromise = null;
export function loadTickers(force = false) {
  if (tickPromise && (!force && Date.now() - tickAt < 60000)) return tickPromise;
  tickAt = Date.now();
  tickPromise = (async () => {
    await loadUniverse().catch(() => {});
    const [b, o, c] = await Promise.allSettled([
      binJson('/api/v3/ticker/24hr?type=MINI', 12000, 80),
      fetchJson('https://www.okx.com/api/v5/market/tickers?instType=SPOT', 10000),
      fetchJson('https://api.exchange.coinbase.com/products/stats', 10000), // 全部交易对 24h 统计（只在 Coinbase 上的币靠它显示价格）
    ]);
    // 某家交易所临时失败时保留它上一次的成交额，避免热门排序和成交额突然变化；15 秒后打开搜索可再试
    const okB = b.status === 'fulfilled' && Array.isArray(b.value);
    const okO = o.status === 'fulfilled' && !!o.value && Array.isArray(o.value.data) && (o.value.code == null || String(o.value.code) === '0');
    const okC = c.status === 'fulfilled' && !!c.value && typeof c.value === 'object' && !Array.isArray(c.value);
    if (!okB || !okO || !okC) tickAt = Date.now() - 45000;
    const cbs = okC ? c.value : {};
    const bySym = new Map();
    if (okB) for (const t of b.value) bySym.set(t.symbol, t);
    const byInst = new Map();
    if (okO) for (const t of o.value.data) byInst.set(t.instId, t);
    for (const m of universe.values()) {
      const bt = m.binance && bySym.get(m.binance), ot = m.okx && byInst.get(m.okx), ct = m.coinbase && cbs[m.coinbase] && cbs[m.coinbase].stats_24hour;
      m.qvB = okB || !m.binance ? (bt ? +bt.quoteVolume : 0) : (m.qvB || 0);
      m.qvO = okO || !m.okx ? (ot ? +ot.volCcy24h : 0) : (m.qvO || 0);
      m.qvC = okC || !m.coinbase ? (ct ? (+ct.volume || 0) * (+ct.last || 0) : 0) : (m.qvC || 0);
      if (bt && +bt.lastPrice) { m.last = +bt.lastPrice; m.chg = +bt.openPrice ? (+bt.lastPrice / +bt.openPrice - 1) * 100 : 0; }
      else if (ot && +ot.last) { m.last = +ot.last; m.chg = +ot.open24h ? (+ot.last / +ot.open24h - 1) * 100 : 0; }
      else if (ct && +ct.last) { m.last = +ct.last; m.chg = +ct.open ? (+ct.last / +ct.open - 1) * 100 : 0; }
      m.qv = m.qvB + m.qvO + m.qvC; // 三家合计，用于搜索排序
      m.qvP = m.binance ? m.qvB : m.okx ? m.qvO : m.qvC; // qvP：主数据源的成交额，用于定门槛（与直接打开链接时一致）
    }
    return universe;
  })();
  return tickPromise;
}
// 单个币的 24h 成交额（USD），用于按币种设定大单门槛
export async function fetchQuoteVolume(m) {
  try {
    const src = primarySource(m);
    if (src === 'binance') { const t = await binJson(`/api/v3/ticker/24hr?symbol=${encodeURIComponent(m.binance)}&type=MINI`, 6000, 2); return { qv: +t.quoteVolume, last: +t.lastPrice, hi: +t.highPrice, lo: +t.lowPrice }; }
    if (src === 'okx') { const j = await fetchJson(`https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(m.okx)}`, 6000); const t = j.data[0]; return { qv: +t.volCcy24h, last: +t.last, hi: +t.high24h, lo: +t.low24h }; }
    const t = await fetchJson(`https://api.exchange.coinbase.com/products/${encodeURIComponent(m.coinbase)}/stats`, 6000);
    return { qv: +t.volume * +t.last, last: +t.last, hi: +t.high, lo: +t.low };
  } catch { return null; }
}

// Binance 24h 行情快照：仅在冷门币的 WebSocket 尚未推送 miniTicker 时使用
export async function fetchBinance24h(m) {
  try {
    const t = await binJson('/api/v3/ticker/24hr?symbol=' + encodeURIComponent(m.binance) + '&type=MINI', 6000, 2);
    const o = { last: +t.lastPrice, open24h: +t.openPrice, high24h: +t.highPrice, low24h: +t.lowPrice, vol24h: +t.volume };
    return [o.last, o.open24h, o.high24h, o.low24h].every(v => isFinite(v) && v > 0) && isFinite(o.vol24h) && o.vol24h >= 0 ? o : null;
  } catch { return null; }
}

// 单个币在三家交易所各自的 24h 成交额（报价币，USDT/USD）。未上架或请求失败为 null，与成交额为 0 区分开
const exVolCache = new Map(); // id → { at, vols }
export async function fetchExchangeVolumes(m) {
  const hit = exVolCache.get(m.id);
  if (hit && Date.now() - hit.at < 60000) return hit.vols;
  const one = async (src) => {
    if (!m[src]) return null;
    try {
      if (src === 'binance') { const t = await binJson(`/api/v3/ticker/24hr?symbol=${encodeURIComponent(m.binance)}&type=MINI`, 6000, 2); return +t.quoteVolume; }
      if (src === 'okx') { const j = await fetchJson(`https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(m.okx)}`, 6000); return +j.data[0].volCcy24h; }
      const t = await fetchJson(`https://api.exchange.coinbase.com/products/${encodeURIComponent(m.coinbase)}/stats`, 6000);
      return (+t.volume || 0) * (+t.last || 0);
    } catch { return null; }
  };
  const [binance, okx, coinbase] = await Promise.all([one('binance'), one('okx'), one('coinbase')]);
  const vols = { binance, okx, coinbase };
  // 至少一家成功才缓存，避免把全失败结果缓存 60 秒
  if ([binance, okx, coinbase].some(v => v != null && isFinite(v))) exVolCache.set(m.id, { at: Date.now(), vols });
  return vols;
}

// 模糊搜索：代码完全匹配 > 前缀 > 包含 > 子序列，同档按成交额排序
export function search(q, limit = 30) {
  q = (q || '').trim().toLowerCase().replace(/[\s/_-]+/g, '');
  if (!q) return [];
  const qa = Object.prototype.hasOwnProperty.call(ALIAS, q) ? ALIAS[q] : null;
  const qs = q.replace(/(usdt|usdc|usd)$/, '') || q;
  const out = [];
  for (const m of universe.values()) {
    const id = m.id; let s = 0;
    if (id === qs || id === qa) s = 1000;
    else if (id.startsWith(qs)) s = 600 - (id.length - qs.length);
    else if (qa && id.startsWith(qa)) s = 550;
    else if (id.includes(qs)) s = 300 - id.indexOf(qs);
    else if (qs.length >= 2) { let i = 0; for (const ch of id) if (ch === qs[i]) i++; if (i === qs.length) s = 80; }
    if (!s) { for (const [k, v] of Object.entries(ALIAS)) if (v === id && k.startsWith(q) && q.length >= 2) { s = 500; break; } }
    if (s) out.push([s + Math.log10((m.qv || 0) + 1) * 12, m]);
  }
  return out.sort((a, b) => b[0] - a[0]).slice(0, limit).map(x => x[1]);
}
// 稳定币（价格锚定 1 美元，没有多空可看）不进“热门”，但仍可搜索
const STABLE = new Set(['usdt', 'usdc', 'fdusd', 'tusd', 'usdp', 'dai', 'usde', 'usd1', 'pyusd', 'busd', 'usds', 'rlusd', 'eurc', 'eur', 'eurq', 'eurr', 'xusd', 'bfusd', 'usdg', 'aeur', 'gusd', 'usdd', 'frax', 'u', 'rwusd']);
export function topByVolume(n = 12) {
  return [...universe.values()].filter(m => m.qv > 0 && !STABLE.has(m.id)).sort((a, b) => b.qv - a.qv).slice(0, n);
}

// 门槛：BTC / ETH 保持原值；其它币按 24h 成交额幂律缩放（成交额越小门槛越低），取整到 1/2/2.5/5×10^n
function nice(v) {
  const e = Math.pow(10, Math.floor(Math.log10(v))), f = v / e;
  return (f < 1.5 ? 1 : f < 2.25 ? 2 : f < 3.5 ? 2.5 : f < 7.5 ? 5 : 10) * e;
}
export function thresholdsFor(id, qv) {
  if (id === 'btc') return { th: { small: 4000, shell: 50000, heavy: 250000, whale: 1e6 }, chips: [20000, 50000, 100000, 500000], defChip: 50000 };
  if (id === 'eth') return { th: { small: 2000, shell: 25000, heavy: 100000, whale: 500000 }, chips: [10000, 25000, 50000, 200000], defChip: 25000 };
  const shell = nice(Math.min(25000, Math.max(500, qv > 0 ? 50000 * Math.pow(qv / 1.5e9, 0.75) : 2000)));
  const chips = [...new Set([nice(shell * 0.4), shell, nice(shell * 2), nice(shell * 10)])];
  return { th: { small: shell * 0.08, shell, heavy: nice(shell * 5), whale: nice(shell * 20) }, chips, defChip: shell };
}

// 最近 / 收藏
const RK = 'cw_recent', FK = 'cw_fav';
const rd = (k) => { try { return JSON.parse(store.getItem(k) || '[]'); } catch { return []; } };
export const recents = () => rd(RK);
export function pushRecent(id) { const r = [id, ...rd(RK).filter(x => x !== id)].slice(0, 8); store.setItem(RK, JSON.stringify(r)); }
export const favorites = () => rd(FK);
export function toggleFav(id) { const f = rd(FK); const i = f.indexOf(id); if (i >= 0) f.splice(i, 1); else f.unshift(id); store.setItem(FK, JSON.stringify(f.slice(0, 30))); return i < 0; }
