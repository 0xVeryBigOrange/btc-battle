// 行情数据层：Binance / OKX / Coinbase 公共 WebSocket（无需 API Key），自动故障切换
// 输出统一事件：trade / ticker / book / status
import { fetchJson, binFetch, binCanSpend, binBlockedFor, binMainBlocked, binMarkMain, binRestHosts } from './net.js?v=012c2dd2';


export const SOURCES = {
  binance: { name: 'Binance', quote: 'USDT' },
  okx: { name: 'OKX', quote: 'USDT' },
  coinbase: { name: 'Coinbase', quote: 'USD' },
};
export const COINS = { btc: 'BTC', eth: 'ETH' };
// m = 市场描述 { id, base, binance:'SOLUSDT'|null, okx:'SOL-USDT'|null, coinbase:'SOL-USD'|null }
export const AUTO_ORDER = ['binance', 'okx', 'coinbase'];

const BINANCE_HOSTS = [
  { ws: 'wss://stream.binance.com:443', rest: 'https://api.binance.com' },
  { ws: 'wss://stream.binance.com:9443', rest: 'https://api.binance.com' },
  { ws: 'wss://data-stream.binance.vision', rest: 'https://data-api.binance.vision' },
];

export class OrderBook {
  constructor() { this.bids = new Map(); this.asks = new Map(); this.ready = false; }
  clear() { this.bids.clear(); this.asks.clear(); this.ready = false; }
  set(side, price, qty) {
    const m = side === 'bid' ? this.bids : this.asks;
    if (qty <= 0) m.delete(price); else m.set(price, qty);
  }
  bestBid() { let b = -Infinity; for (const p of this.bids.keys()) if (p > b) b = p; return b; }
  bestAsk() { let a = Infinity; for (const p of this.asks.keys()) if (p < a) a = p; return a; }
  // 删除交叉/过期价位（快照外的残留），保持盘口一致
  prune() {
    const bb = this.bestBid(), ba = this.bestAsk();
    if (bb >= ba && isFinite(bb) && isFinite(ba)) {
      // 交叉时以较新的成交价附近为准：简单移除交叉部分
      const mid = (bb + ba) / 2;
      for (const p of this.bids.keys()) if (p >= mid) this.bids.delete(p);
      for (const p of this.asks.keys()) if (p <= mid) this.asks.delete(p);
    }
  }
}

// ---------------- Binance ----------------
function connectBinance(h, hostIdx, m) {
  const S = m.binance.toLowerCase();
  const host = BINANCE_HOSTS[hostIdx];
  const book = new OrderBook();
  let closed = false, ws, buffer = [], lastU = null, syncing = false, resyncTimer, lastSnap = 0;
  // 深度快照的 REST 域名：WebSocket 走主域名但 REST 主域名被拦（451/403/网络错误）时改用 vision，成功后记住，之后的定时刷新直接用它
  let snapRest = host.rest;
  let wsMsg = false; // 这条 WebSocket 是否收到过消息（见 snapshot 末尾）
  const url = `${host.ws}/stream?streams=${S}@aggTrade/${S}@depth@100ms/${S}@miniTicker`;
  ws = new WebSocket(url);

  async function snapshot() {
    if (syncing || closed) return;
    syncing = true;
    try {
      // 5000 档（权重 250）覆盖更深；额度紧张时降到 1000 档（权重 50），再不够就稍后重试
      const lim = binCanSpend(250) ? 5000 : binCanSpend(50) ? 1000 : 0;
      if (!lim) { syncing = false; setTimeout(snapshot, Math.max(5000, binBlockedFor())); return; }
      let d, snapErr;
      const rests = [snapRest, host.rest, ...binRestHosts()].filter((v, i, a) => a.indexOf(v) === i);
      for (const rest of rests) {
        try { d = await binFetch(`${rest}/api/v3/depth?symbol=${m.binance}&limit=${lim}`, lim === 5000 ? 250 : 50); snapRest = rest; break; }
        catch (e) { snapErr = e; if (e.rate || closed) break; } // 限流 / 本地额度不足时不换域名重试
      }
      if (!d) throw snapErr;
      if (closed) return;
      book.clear();
      for (const [p, q] of d.bids) book.set('bid', +p, +q);
      for (const [p, q] of d.asks) book.set('ask', +p, +q);
      lastU = d.lastUpdateId;
      const pending = buffer; buffer = [];
      for (let i = 0; i < pending.length; i++) { applyDiff(pending[i], true); if (lastU == null) { buffer = pending.slice(i); break; } }
      // 快照比缓冲的增量还旧（中间缺包）→ 重新拉快照，否则盘口会一直停在旧状态直到下次定时刷新
      if (lastU == null) { syncing = false; setTimeout(snapshot, 500); return; }
      book.ready = true; lastSnap = Date.now();
      // 只有这条 WebSocket 确实收到过推送，REST 快照才算“在线”：连接被拦截时可能一直停在“已连接”却没有任何推送，
      // 若此时用（已能从 vision 拿到的）快照标记在线，就不会再切换备用线路 / 交易所，价格也会一直不更新
      if (ws.readyState === 1 && wsMsg) h.onBook(book);
    } catch (e) {
      h.onLog && h.onLog('Binance 深度快照失败: ' + e.message);
      setTimeout(() => { syncing = false; snapshot(); }, Math.max(3000, binBlockedFor()));
      return;
    }
    syncing = false;
  }
  function applyDiff(ev, fromBuffer) {
    if (lastU == null) { buffer.push(ev); return; }
    if (ev.u <= lastU) return;
    if (ev.U > lastU + 1) { // 丢包，重新同步
      book.ready = false; lastU = null; buffer = [ev]; if (!fromBuffer) snapshot(); return;
    }
    for (const [p, q] of ev.b) book.set('bid', +p, +q);
    for (const [p, q] of ev.a) book.set('ask', +p, +q);
    lastU = ev.u;
    if (!fromBuffer) h.onBook(book);
  }

  ws.onopen = () => { h.onOpen(); snapshot(); };
  ws.onmessage = (e) => {
    wsMsg = true;
    let m; try { m = JSON.parse(e.data); } catch { return; }
    const s = m && m.stream, d = m && m.data;
    if (!d || typeof s !== 'string') return;
    // 服务器即将维护下线（!serverShutdown，T = 计划断开时间）→ 马上换一条新连接，不等被踢下线再走“断开 → 退避重连”
    if (s === '!serverShutdown' || d.e === 'serverShutdown') { h.onRenew && h.onRenew('serverShutdown'); return; }
    if (s.endsWith('@aggTrade')) {
      h.onTrade({ price: +d.p, qty: +d.q, side: d.m ? 'sell' : 'buy', ts: d.T, id: d.a });
    } else if (s.endsWith('@depth@100ms')) {
      if (syncing || lastU == null) buffer.push(d); else applyDiff(d, false);
      if (buffer.length > 2000) buffer.splice(0, buffer.length - 2000);
    } else if (s.endsWith('@miniTicker')) {
      h.onTicker({ last: +d.c, open24h: +d.o, high24h: +d.h, low24h: +d.l, vol24h: +d.v, qv: +d.q });
    }
  };
  ws.onerror = () => {};
  ws.onclose = () => { if (!closed) h.onClose(); };
  // 定期刷新快照，补齐快照范围外的价位。后台标签页跳过（5000 档快照约 50KB、权重 250；增量流仍在跑，盘口不会失步），
  // 切回前台时若已超过 2 分钟没刷新就马上补一次
  const resync = () => { if (!closed && !syncing && ws.readyState === 1 && !document.hidden && Date.now() - lastSnap >= 100000) { lastU = null; snapshot(); } };
  resyncTimer = setInterval(resync, 120000);
  document.addEventListener('visibilitychange', resync);
  // 单条连接最长 24 小时，到点会被服务器断开 → 23 小时 50 分主动换新连接
  const renewTimer = setTimeout(() => { if (!closed) h.onRenew && h.onRenew('24h'); }, (23 * 60 + 50) * 60000);
  return { close() { closed = true; clearInterval(resyncTimer); clearTimeout(renewTimer); document.removeEventListener('visibilitychange', resync); try { ws.close(); } catch {} }, book };
}

// ---------------- OKX ----------------
function connectOKX(h, m) {
  const I = m.okx;
  const book = new OrderBook();
  let closed = false, pingT, bookT;
  const ws = new WebSocket('wss://ws.okx.com/ws/v5/public');
  // books5（前 5 档，有变化时每 100ms 推送）覆盖到 REST 整本盘口的最前端：买一/卖一、价差和近价深度实时更新，
  // 不再要等 2.5 秒一次的 REST 轮询（以前最新价常常跑到显示的买一/卖一之外）。远端档位仍由 REST 补齐
  let top = null;
  function applyTop(t) {
    const bids = t.bids || [], asks = t.asks || [];
    if (bids.length) { const lo = +bids[bids.length - 1][0]; for (const p of book.bids.keys()) if (p >= lo) book.bids.delete(p); }
    if (asks.length) { const hi = +asks[asks.length - 1][0]; for (const p of book.asks.keys()) if (p <= hi) book.asks.delete(p); }
    for (const [p, q] of bids) book.set('bid', +p, +q);
    for (const [p, q] of asks) book.set('ask', +p, +q);
    book.prune();
  }
  // 上一次整本盘口还没返回时不重复请求：慢网络下避免叠加下载（每次约几十 KB），也避免旧响应晚到、覆盖较新的盘口
  let bookBusy = false;
  async function pollBook() {
    if (closed || bookBusy) return;
    if (document.hidden && book.ready) return; // 后台标签页暂停轮询（看不到盘口，省请求）
    bookBusy = true;
    try {
      const j = await fetchJson(`https://www.okx.com/api/v5/market/books-full?instId=${I}&sz=5000`);
      if (closed) return;
      const d = j.data && j.data[0]; if (!d) return;
      book.clear();
      for (const [p, q] of d.bids) book.set('bid', +p, +q);
      for (const [p, q] of d.asks) book.set('ask', +p, +q);
      if (top && +top.ts > +d.ts) applyTop(top); // REST 快照比最近一次 books5 旧 → 前 5 档以 books5 为准
      book.ready = true; h.onBook(book);
    } catch (e) { h.onLog && h.onLog('OKX 深度获取失败: ' + e.message); }
    finally { bookBusy = false; }
  }
  ws.onopen = () => {
    ws.send(JSON.stringify({ op: 'subscribe', args: [
      { channel: 'trades', instId: I }, { channel: 'tickers', instId: I }, { channel: 'books5', instId: I }] }));
    pingT = setInterval(() => ws.readyState === 1 && ws.send('ping'), 20000);
    h.onOpen(); pollBook(); bookT = setInterval(pollBook, 2500);
  };
  ws.onmessage = (e) => {
    if (e.data === 'pong') return;
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (!m || !Array.isArray(m.data) || !m.data.length || !m.arg) return;
    if (m.arg.channel === 'trades') {
      for (const t of m.data) h.onTrade({ price: +t.px, qty: +t.sz, side: t.side, ts: +t.ts });
    } else if (m.arg.channel === 'tickers') {
      const t = m.data[0];
      h.onTicker({ last: +t.last, open24h: +t.open24h, high24h: +t.high24h, low24h: +t.low24h, vol24h: +t.vol24h, qv: +t.volCcy24h });
    } else if (m.arg.channel === 'books5') {
      top = m.data[0];
      if (book.ready) { applyTop(top); h.onBook(book); }
    }
  };
  ws.onerror = () => {};
  // 切回前台马上拉一次盘口，不用等下一个 2.5 秒轮询（后台期间盘口暂停刷新）
  const onVis = () => { if (!document.hidden && !closed && ws.readyState === 1) pollBook(); };
  document.addEventListener('visibilitychange', onVis);
  ws.onclose = () => { clearInterval(pingT); clearInterval(bookT); document.removeEventListener('visibilitychange', onVis); if (!closed) h.onClose(); };
  return { close() { closed = true; clearInterval(pingT); clearInterval(bookT); document.removeEventListener('visibilitychange', onVis); try { ws.close(); } catch {} }, book };
}

// ---------------- Coinbase ----------------
function connectCoinbase(h, m) {
  const P = m.coinbase;
  const book = new OrderBook();
  let closed = false, lastEmit = 0;
  const ws = new WebSocket('wss://ws-feed.exchange.coinbase.com');
  ws.onopen = () => {
    ws.send(JSON.stringify({ type: 'subscribe', product_ids: [P], channels: ['matches', 'ticker', 'level2_batch'] }));
    h.onOpen();
  };
  ws.onmessage = (e) => {
    let d; try { d = JSON.parse(e.data); } catch { return; }
    if (!d) return;
    switch (d.type) {
      case 'match': // side 为挂单方方向，主动方相反
        h.onTrade({ price: +d.price, qty: +d.size, side: d.side === 'sell' ? 'buy' : 'sell', ts: Date.parse(d.time) });
        break;
      case 'ticker':
        h.onTicker({ last: +d.price, open24h: +d.open_24h, high24h: +d.high_24h, low24h: +d.low_24h, vol24h: +d.volume_24h, qv: +d.volume_24h * +d.price });
        break;
      case 'snapshot':
        book.clear();
        for (const [p, q] of d.bids) book.set('bid', +p, +q);
        for (const [p, q] of d.asks) book.set('ask', +p, +q);
        book.ready = true; h.onBook(book); break;
      case 'l2update': {
        for (const [s, p, q] of d.changes) book.set(s === 'buy' ? 'bid' : 'ask', +p, +q);
        const now = Date.now(); if (now - lastEmit > 100) { lastEmit = now; h.onBook(book); }
        break;
      }
      case 'error': h.onLog && h.onLog('Coinbase: ' + d.message); break;
    }
  };
  ws.onerror = () => {};
  ws.onclose = () => { if (!closed) h.onClose(); };
  return { close() { closed = true; try { ws.close(); } catch {} }, book };
}

const PROBE_MIN = 60000, PROBE_MAX = 600000;
const CONNECTORS = { binance: connectBinance, okx: connectOKX, coinbase: connectCoinbase };

/**
 * 带自动切换的行情管理器
 * mode: 'auto' | 'binance' | 'okx' | 'coinbase'
 */
export class FeedManager {
  constructor(handlers) {
    this.h = handlers; this.conn = null; this.mode = 'auto';
    this.order = AUTO_ORDER; this.idx = 0; this.binanceHost = 0;
    this.lastData = 0; this.fails = 0; this.gen = 0;
    this.probeEvery = PROBE_MIN; this.nextProbe = 0; this.probing = false; this.switchedBackAt = 0;
    this.watchdog = setInterval(() => this._check(), 2000);
  }
  start(mode = 'auto', market = this.market) {
    this.market = market;
    const avail = AUTO_ORDER.filter(s => market[s]);
    if (mode !== 'auto' && !market[mode]) mode = 'auto'; // 该交易所没有这个币 → 自动
    this.mode = mode;
    this.order = mode === 'auto' ? avail : [mode];
    this.idx = 0; this.binanceHost = this._binStart(); this.binTriedMain = false; this.fails = 0;
    this.probeEvery = PROBE_MIN; this.switchedBackAt = 0;
    this._connect();
  }
  // 已知主域名在本地区不可用 → 直接从 vision 开始
  _binStart() { return binMainBlocked() ? BINANCE_HOSTS.length - 1 : 0; }
  get source() { return this.order[this.idx]; }
  _connect() {
    if (this.conn) this.conn.close();
    const gen = ++this.gen;
    const src = this.source;
    this.openedAt = Date.now(); this.lastData = 0; this.gotData = false;
    // 自动模式下落到了备用源（OKX / Coinbase），而这个币 Binance 也有 → 稍后探测 Binance 是否恢复
    this.nextProbe = this.mode === 'auto' && src !== 'binance' && this.market && this.market.binance ? Date.now() + this.probeEvery : 0;
    const label = SOURCES[src].name + (src === 'binance' && this.binanceHost === 2 ? ' (vision)' : '');
    this.h.onStatus('connecting', label, src);
    const guard = (fn) => (...a) => { if (gen === this.gen) fn(...a); };
    const hh = {
      onOpen: guard(() => this.h.onStatus('open', label, src)),
      onClose: guard(() => this._fail('eClosed')),
      // 交易所预告断开（维护 / 24 小时上限）：直接重连同一线路，不显示“断开”、不计失败次数、不触发切换交易所
      onRenew: guard((why) => { console.info(`${label} 预告断开（${why}），提前换新连接`); this._connect(); }),
      onTrade: guard((t) => { this._alive(label, src); this.h.onTrade(t, src); }),
      onTicker: guard((t) => { this._alive(label, src); this.h.onTicker(t, src); }),
      onBook: guard((b) => { this._alive(label, src); this.h.onBook(b, src); }), // 冷门币可能很久没成交，盘口更新也算“在线”
      onLog: (m) => console.warn(m),
    };
    try {
      this.conn = src === 'binance' ? CONNECTORS.binance(hh, this.binanceHost, this.market) : CONNECTORS[src](hh, this.market);
    } catch (e) { this._fail(e.message); }
  }
  _alive(label, src) {
    this.lastData = Date.now();
    if (!this.gotData) {
      this.gotData = true; this.fails = 0; this.h.onStatus('live', label, src);
      // 主域名两个端口都连不上、vision 却有数据 → 多半是地区限制，记下来；主域名有数据 → 清除标记
      if (src === 'binance') { if (this.binanceHost < BINANCE_HOSTS.length - 1) binMarkMain(true); else if (this.binTriedMain) binMarkMain(false); }
    }
  }
  _check() {
    if (!this.conn) return;
    const now = Date.now();
    if (!this.gotData && now - this.openedAt > 9000) this._fail('eTimeout');
    else if (this.gotData && now - this.lastData > 20000) this._fail('eStall');
    else if (this.nextProbe && now >= this.nextProbe && this.gotData && !this.probing && !document.hidden && navigator.onLine !== false) this._probeBinance();
  }
  // 探测 Binance WebSocket：能订阅成功就切回主数据源；探测失败则拉长下次探测间隔（1 → 2 → 4 … 最长 10 分钟）
  _probeBinance() {
    const gen = this.gen, sym = String(this.market.binance).toLowerCase(), tries = binMainBlocked() ? [2, 0] : [0, 2];
    this.probing = true; this.nextProbe = 0;
    const next = () => {
      if (gen !== this.gen || this.source === 'binance') { this.probing = false; return; }
      if (!tries.length) {
        this.probing = false; this.probeEvery = Math.min(this.probeEvery * 2, PROBE_MAX); this.nextProbe = Date.now() + this.probeEvery; return;
      }
      const hostIdx = tries.shift(); let done = false, ws, to;
      const finish = (ok) => {
        if (done) return; done = true; clearTimeout(to);
        try { ws && ws.close(); } catch {}
        if (!ok) return next();
        this.probing = false;
        if (gen !== this.gen || this.source === 'binance' || this.mode !== 'auto') return;
        const i = this.order.indexOf('binance'); if (i < 0) return;
        console.info('Binance 已恢复，切回主数据源');
        this.switchedBackAt = Date.now(); this.idx = i; this.binanceHost = hostIdx; this.fails = 0;
        this._connect();
      };
      try { ws = new WebSocket(`${BINANCE_HOSTS[hostIdx].ws}/ws`); } catch { return finish(false); }
      to = setTimeout(() => finish(false), 8000);
      ws.onopen = () => { try { ws.send(JSON.stringify({ method: 'SUBSCRIBE', params: [`${sym}@aggTrade`], id: 7 })); } catch { finish(false); } };
      ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch { return; } if (m && ((m.id === 7 && m.result === null) || m.e === 'aggTrade')) finish(true); else if (m && m.id === 7) finish(false); };
      ws.onerror = () => finish(false); ws.onclose = () => finish(false);
    };
    next();
  }
  _fail(reason) {
    const gen = this.gen;
    this.h.onStatus('error', reason, this.source);
    this.fails++;
    // 刚切回 Binance 又断了 → 说明还不稳定，拉长下次探测间隔，避免来回切换
    if (this.source === 'binance' && this.switchedBackAt && Date.now() - this.switchedBackAt < 90000) { this.probeEvery = Math.min(this.probeEvery * 2, PROBE_MAX); this.switchedBackAt = 0; }
    // Binance 先尝试备用域名
    if (this.source === 'binance' && this.binanceHost < BINANCE_HOSTS.length - 1 && !this.gotData) { this.binanceHost++; this.binTriedMain = this.binanceHost === BINANCE_HOSTS.length - 1; }
    else if (this.mode === 'auto' && (this.fails >= 2 || !this.gotData)) {
      this.idx = (this.idx + 1) % this.order.length; this.binanceHost = this._binStart(); this.binTriedMain = false; this.fails = 0;
    }
    if (this.conn) { this.conn.close(); this.conn = null; }
    const delay = Math.min(1000 * Math.pow(1.6, this.fails), 10000);
    setTimeout(() => { if (gen === this.gen) this._connect(); }, delay);
  }
  stop() { clearInterval(this.watchdog); if (this.conn) this.conn.close(); this.conn = null; this.gen++; }
}

// Binance 最近 N 秒的 1 秒 K 线（含主动买入量），用于开页时回填 10秒/1分钟/5分钟 窗口
// 返回 [{ t: 开盘毫秒(交易所时间), c: 收盘价, v: 成交量, tb: 主动买入量, q: 成交额, tbq: 主动买入额, n: 笔数 }]
export async function fetchBinance1s(m, hostIdx = 0, limit = 300) {
  const hosts = [BINANCE_HOSTS[hostIdx].rest, ...BINANCE_HOSTS.map(h => h.rest)].filter((v, i, a) => a.indexOf(v) === i);
  for (const host of hosts) {
    try {
      const k = await binFetch(`${host}/api/v3/klines?symbol=${m.binance}&interval=1s&limit=${limit}`, 2, 6000);
      return k.map(x => ({ t: x[0], c: +x[4], v: +x[5], q: +x[7], n: x[8], tb: +x[9], tbq: +x[10] }));
    } catch (e) { if (e.rate) return null; }
  }
  return null;
}

// Binance 逐笔成交（aggTrades）：从 beforeId 往回翻页，直到早于 sinceMs、到达 afterId 或翻满 maxPages 页
// 返回按 id 升序、id 在 (afterId, beforeId) 之间的成交 [{ id, p, q, T, m }]
// onPage(已拿到的部分)：每翻完一页、还要继续翻时回调一次，便于先显示已加载的大单
export async function fetchBinanceAggTrades(m, hostIdx, beforeId, sinceMs, afterId = 0, maxPages = 15, alive = () => true, onPage = null) {
  const S = m.binance;
  // REST 域名：先用当前 WebSocket 线路对应的域名，失败（如主域名被地区限制 451）再换另一个 Binance REST 域名
  const hosts = [BINANCE_HOSTS[hostIdx]?.rest, ...binRestHosts()].filter((v, i, a) => v && a.indexOf(v) === i);
  let hi = 0;
  let out = [], from = Math.max(afterId + 1, beforeId - 1000);
  try {
    for (let i = 0; i < maxPages; i++) {
      const lim = Math.min(1000, beforeId - from);
      if (lim <= 0) break;
      if (!alive()) return null; // 已切换币种 → 停止翻页，省下请求权重
      if (!binCanSpend(4 + 200)) break; // 每页权重 4；给盘口快照留余量，额度不足就只用已拿到的部分
      let a;
      for (;;) {
        try { a = await binFetch(`${hosts[hi]}/api/v3/aggTrades?symbol=${S}&fromId=${from}&limit=${lim}`, 4, 8000); break; }
        catch (e) { if (e.rate || hi >= hosts.length - 1) throw e; hi++; }
      }
      const rows = a.filter(x => x.a < beforeId && x.a > afterId).map(x => ({ id: x.a, p: +x.p, q: +x.q, T: x.T, m: x.m }));
      out = rows.concat(out);
      if (!a.length || from <= afterId + 1 || (sinceMs && a[0].T < sinceMs)) break;
      if (onPage && i < maxPages - 1) onPage(out);
      beforeId = from; from = Math.max(afterId + 1, from - 1000);
    }
  } catch (e) { if (!out.length) return null; }
  return sinceMs ? out.filter(x => x.T >= sinceMs) : out;
}

// Binance 最新一笔逐笔成交的 id（冷门币连上后一直没成交时，用它作为大单回填的起点）
export async function fetchBinanceLastAggId(m, hostIdx = 0) {
  const hosts = [BINANCE_HOSTS[hostIdx]?.rest, ...binRestHosts()].filter((v, i, a) => v && a.indexOf(v) === i);
  for (const host of hosts) {
    try {
      const a = await binFetch(`${host}/api/v3/aggTrades?symbol=${m.binance}&limit=1`, 4, 6000);
      return a.length && Number.isSafeInteger(a[0].a) ? a[0].a : null;
    } catch (e) { if (e.rate) return null; }
  }
  return null;
}

// 双币迷你行情（REST 轮询，独立于主连接）：返回 { btc:{last,chg}, eth:{last,chg} }
export async function fetchMiniTickers() {
  const tries = [
    async () => {
      for (const host of binRestHosts()) {
        try {
          const j = await binFetch(`${host}/api/v3/ticker/24hr?symbols=${encodeURIComponent('["BTCUSDT","ETHUSDT"]')}&type=MINI`, 4, 5000);
          const o = {};
          for (const t of j) o[t.symbol === 'BTCUSDT' ? 'btc' : 'eth'] = { last: +t.lastPrice, chg: (+t.lastPrice / +t.openPrice - 1) * 100 };
          return o;
        } catch {}
      }
      throw new Error('binance');
    },
    async () => {
      // OKX 备用小行情：BTC、ETH 并行请求，缩短等待时间；请求次数不变
      const cs = ['btc', 'eth'];
      const js = await Promise.all(cs.map(c => fetchJson(`https://www.okx.com/api/v5/market/ticker?instId=${c.toUpperCase()}-USDT`, 5000)));
      const o = {};
      cs.forEach((c, i) => { const t = js[i].data[0]; o[c] = { last: +t.last, chg: (+t.last / +t.open24h - 1) * 100 }; });
      return o;
    },
  ];
  for (const f of tries) { try { return await f(); } catch {} }
  return null;
}

// OKX 最近成交（REST，每页 100 条，按 tradeId 往回翻页）：用于 OKX 数据源开页时回填 10秒/1分钟/5分钟 窗口和大单
// 返回 { trades: 按时间升序 [{ ts, p, q, side(主动方) }], complete: 是否已覆盖到 sinceMs }
// onPage(部分结果)：每翻完一页、还要继续翻时回调一次，便于先显示已加载的大单
// 公共成交分页：OKX 每页最多 100 笔（约 20 次 / 2 秒），Coinbase 每页最多 1000 笔。
// 行情快时 5 分钟窗口远超旧上限（OKX 12 页 / Coinbase 3 页），多翻几页并在 429 时退避重试。
// 解析、排序、去重与 onPage 形状不变，最终合并结果与一次翻完再显示一致。
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export const OKX_TRADE_PAGES = 80;
export const CB_TRADE_PAGES = 50;
const PAGE_GAP = 200;
const MAX_429 = 5;

export async function fetchOkxTrades(m, sinceMs, maxPages = OKX_TRADE_PAGES, alive = () => true, onPage = null) {
  const out = []; let after = '', complete = false, n429 = 0, n5xx = 0, pages = 0, requests = 0;
  for (let i = 0; i < maxPages; i++) {
    if (!alive()) return null;
    let j;
    try {
      requests++;
      j = await fetchJson(`https://www.okx.com/api/v5/market/history-trades?instId=${encodeURIComponent(m.okx)}&limit=100${after ? '&type=1&after=' + encodeURIComponent(after) : ''}`, 6000);
    } catch (e) {
      const st = e && e.status;
      const retry = (st === 429 && n429 < MAX_429) || (st >= 500 && st < 600 && n5xx < 2);
      if (retry) {
        if (st === 429) n429++; else n5xx++;
        await sleep(st === 429 ? Math.min(8000, 1000 * (1 << (n429 - 1))) : 600 * n5xx);
        i--;
        continue;
      }
      break;
    }
    const d = j && Array.isArray(j.data) ? j.data : [];
    if (!d.length) { complete = true; break; }
    pages++;
    for (const t of d) { const ts = +t.ts, p = +t.px, q = +t.sz; if (ts > 0 && p > 0 && q > 0) out.push({ ts, p, q, side: t.side === 'sell' ? 'sell' : 'buy' }); }
    const last = d[d.length - 1]; after = last.tradeId;
    if (+last.ts < sinceMs) { complete = true; break; }
    if (onPage && i < maxPages - 1) onPage({ trades: out.slice().sort((a, b) => a.ts - b.ts), complete: false });
    if (i < maxPages - 1) await sleep(PAGE_GAP); // OKX 公共接口约 20 次 / 2 秒
  }
  out.sort((a, b) => a.ts - b.ts);
  return { trades: out, complete, pages, requests };
}
// Coinbase 最近成交（REST，每页最多 1000 条，用 cb-after 往回翻页）。side 是挂单方方向，主动方取反
export async function fetchCoinbaseTrades(m, sinceMs, maxPages = CB_TRADE_PAGES, alive = () => true, onPage = null) {
  const out = []; let after = '', complete = false, n429 = 0, n5xx = 0, pages = 0, requests = 0;
  for (let i = 0; i < maxPages; i++) {
    if (!alive()) return null;
    let d, nextAfter = '';
    try {
      const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 6000);
      try {
        requests++;
        const r = await fetch(`https://api.exchange.coinbase.com/products/${encodeURIComponent(m.coinbase)}/trades?limit=1000${after ? '&after=' + encodeURIComponent(after) : ''}`, { signal: ctl.signal });
        if (r.status === 429 || (r.status >= 500 && r.status < 600)) {
          if (r.status === 429) {
            if (n429 >= MAX_429) break;
            n429++;
            const ra = parseInt(r.headers.get('Retry-After'), 10);
            await sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : Math.min(8000, 1000 * (1 << (n429 - 1))));
          } else {
            if (n5xx >= 2) break;
            n5xx++;
            await sleep(600 * n5xx);
          }
          i--;
          continue;
        }
        if (!r.ok) break;
        nextAfter = r.headers.get('cb-after') || ''; d = await r.json();
      } finally { clearTimeout(to); }
    } catch { break; }
    if (!Array.isArray(d) || !d.length) { complete = true; break; }
    pages++;
    let oldest = Infinity;
    for (const t of d) { const ts = Date.parse(t.time), p = +t.price, q = +t.size; if (ts > 0 && p > 0 && q > 0) { out.push({ ts, p, q, side: t.side === 'sell' ? 'buy' : 'sell' }); if (ts < oldest) oldest = ts; } }
    if (oldest < sinceMs) { complete = true; break; }
    if (!nextAfter || nextAfter === after) break;
    if (onPage && i < maxPages - 1) onPage({ trades: out.slice().sort((a, b) => a.ts - b.ts), complete: false });
    after = nextAfter;
    if (i < maxPages - 1) await sleep(PAGE_GAP);
  }
  out.sort((a, b) => a.ts - b.ts);
  return { trades: out, complete, pages, requests };
}
