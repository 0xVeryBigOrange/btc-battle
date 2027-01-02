// 匿名喊单评论区 + 弹幕：Supabase REST（读/写）+ Realtime WebSocket（postgres_changes INSERT），不依赖 SDK
import { ls as store, ss as sessStore } from './store.js?v=cedbf7f8';
// 只使用公开的 publishable key；表开启 RLS，匿名只能读和发，数据库端限流（同 IP 3 秒 1 条 / 每分钟 10 条）
import { t as T, onLang, lang as _lang } from './i18n.js?v=cedbf7f8';

const SB_URL = 'https://gtdvykkdvpzsnhlqlgun.supabase.co';
const SB_KEY = 'sb_publishable_i5XDXdgwAMTA0PHFCWTeew_qDAv9-pU';
const COLS = 'id,created_at,coin,side,nick,body';
const MAX_LIST = 100, REPLAY = 20, MAX_LEN = 140, MAX_NICK = 16;
const $ = (id) => document.getElementById(id);
const SIDES = new Set(['bull', 'bear', 'neutral']);
const COIN_RE = /^[A-Za-z0-9\u4e00-\u9fff]{1,20}$/;
// 与数据库端 private.clean_text 一致：去掉控制字符、零宽空格、双向覆盖/嵌入/隔离字符，限制叠加符号与换行
const BAD_CH = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\ufff9-\ufffb]/g;
const ZALGO = /([\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]{2})[\u0300-\u036f\u1ab0-\u1aff\u1dc0-\u1dff\u20d0-\u20ff\ufe20-\ufe2f]+/g;
function clean(t, single) {
  t = String(t ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(BAD_CH, '').replace(ZALGO, '$1');
  if (single) return t.replace(/\s+/g, ' ').trim();
  t = t.replace(/ +\n/g, '\n').replace(/\n{3,}/g, '\n\n');
  const L = t.split('\n'); if (L.length > 6) t = L.slice(0, 6).join('\n') + ' ' + L.slice(6).join(' ');
  return t.replace(/^[ \n]+|[ \n]+$/g, '');
}
const cpLen = (x) => Array.from(x).length;
// 只渲染格式正确的行（REST 与 Realtime 都过一遍），伪造/异常数据直接丢弃
function valid(r) {
  if (!r || typeof r !== 'object') return null;
  const id = Number(r.id);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  if (!SIDES.has(r.side) || typeof r.body !== 'string' || typeof r.nick !== 'string' || typeof r.coin !== 'string') return null;
  const body = clean(r.body, false), nick = clean(r.nick, true).slice(0, 32);
  if (!body || cpLen(body) > MAX_LEN || !nick || !COIN_RE.test(r.coin)) return null;
  const d = new Date(r.created_at); if (isNaN(d)) return null;
  return { id, created_at: r.created_at, coin: r.coin, side: r.side, nick, body };
}

const H = { apikey: SB_KEY, 'Content-Type': 'application/json' };
async function rest(path, opt = {}, ms = 8000) {
  const ac = new AbortController(); const to = setTimeout(() => ac.abort(), ms);
  try {
    const r = await fetch(SB_URL + '/rest/v1/' + path, { ...opt, headers: { ...H, ...(opt.headers || {}) }, signal: ac.signal });
    const txt = await r.text(); let j = null; try { j = txt ? JSON.parse(txt) : null; } catch {}
    if (!r.ok) { const e = new Error((j && j.message) || ('HTTP ' + r.status)); e.status = r.status; throw e; }
    return j;
  } finally { clearTimeout(to); }
}

// ---------- 弹幕 ----------
class Danmaku {
  constructor(host) {
    this.host = host; this.queue = []; this.live = 0; this.lanes = []; const pref = store.getItem('cw_dm'); this.on = pref === '1' || (pref !== '0' && !(typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)); // 系统开启“减少动态效果”时默认关弹幕，可手动打开
    this.layer = document.createElement('div'); this.layer.className = 'danmaku'; this.layer.setAttribute('aria-hidden', 'true');
    host.appendChild(this.layer);
    this.timer = setInterval(() => this.pump(), 180);
  }
  setOn(v) { this.on = v; store.setItem('cw_dm', v ? '1' : '0'); if (!v) { this.queue.length = 0; this.layer.replaceChildren(); this.live = 0; this.lanes = []; } }
  geom() {
    const w = this.host.clientWidth, h = this.host.clientHeight;
    const small = w < 640, lh = small ? 26 : 32, top = small ? 46 : 52, bottom = small ? 34 : 40;
    const n = Math.max(2, Math.min(10, Math.floor((h - top - bottom) / lh)));
    return { w, h, lh, top, n, speed: Math.max(90, Math.min(190, w / 7.5)), cap: small ? 10 : 22 };
  }
  push(c, opt = {}) {
    if (!this.on || document.hidden) return;
    this.queue.push({ c, ...opt });
    if (this.queue.length > 40) this.queue.splice(0, this.queue.length - 40); // 太多就丢旧的，保证不卡
  }
  pump() {
    if (!this.on || document.hidden || !this.queue.length) return;
    const g = this.geom(); if (g.w < 50) return;
    const now = performance.now();
    while (this.queue.length && this.live < g.cap) {
      if (this.lanes.length !== g.n) this.lanes = Array.from({ length: g.n }, (_, i) => this.lanes[i] || 0);
      // 选最早空出来的车道（从上往下优先）
      let lane = -1; for (let i = 0; i < g.n; i++) if (this.lanes[i] <= now) { lane = i; break; }
      if (lane < 0) return;
      const it = this.queue.shift();
      this.fly(it, lane, g, now);
    }
  }
  fly({ c, mine, tag }, lane, g, now) {
    const el = document.createElement('div');
    el.dir = 'auto';
    el.className = 'dm ' + (c.side === 'bull' ? 'bull' : c.side === 'bear' ? 'bear' : 'neu') + (mine ? ' mine' : '');
    if (tag) { const s = document.createElement('span'); s.className = 'dm-tag'; s.textContent = tag; el.appendChild(s); }
    el.appendChild(document.createTextNode(c.body));
    el.style.top = (g.top + lane * g.lh) + 'px';
    el.style.transform = `translateX(${g.w}px)`;
    this.layer.appendChild(el); this.live++;
    const w = el.offsetWidth, dist = g.w + w + 20, dur = dist / g.speed * 1000;
    this.lanes[lane] = now + (w + 48) / g.speed * 1000; // 车头全部进场 + 间距后才放下一条（同速，不会追尾）
    const a = el.animate([{ transform: `translateX(${g.w}px)` }, { transform: `translateX(${-w - 20}px)` }], { duration: dur, easing: 'linear' });
    const done = () => { if (el.isConnected) { el.remove(); this.live--; } };
    a.onfinish = done; a.oncancel = done;
  }
}

// ---------- 评论区 ----------
export function initChat({ getCoin, battleHost }) {
  const list = $('chatList'), input = $('chatIn'), nickIn = $('chatNick'), msg = $('chatMsg'), cnt = $('chatCnt'), live = $('chatLive');
  const dm = new Danmaku(battleHost);
  const items = new Map(); // id → comment
  let mine0 = []; try { mine0 = JSON.parse(sessStore.getItem('cw_mine') || '[]'); } catch {}
  const mine = new Set(Array.isArray(mine0) ? mine0.filter(Number.isSafeInteger) : []);
  let lastId = 0, state = 'loading', ws = null, wsRef = 0, hb = null, alive = true, probeT = null, backoff = 1000, cooldown = 0, msgTimer = null, retryT = null;

  // 昵称：本机固定一个随机编号，前缀随语言（中文 韭菜#1234 / 英文 Degen#1234）
  let nickNum = store.getItem('cw_nick_num');
  if (!/^\d{4}$/.test(nickNum || '')) {
    const old = (store.getItem('cw_nick_def') || '').match(/(\d{4})$/);
    nickNum = old ? old[1] : String(Math.floor(Math.random() * 10000)).padStart(4, '0');
    store.setItem('cw_nick_num', nickNum); store.removeItem('cw_nick_def');
  }
  const defNick = () => T('chatNickPre') + '#' + nickNum;
  nickIn.value = Array.from(clean(store.getItem('cw_nick') || '', true)).slice(0, MAX_NICK).join('');
  nickIn.placeholder = defNick();
  nickIn.addEventListener('change', () => { nickIn.value = Array.from(clean(nickIn.value, true)).slice(0, MAX_NICK).join(''); store.setItem('cw_nick', nickIn.value); });
  // maxlength 按 UTF-16 计数（emoji 算 2），这里按字符数截断，与保存 / 发帖时的 16 字一致；输入过程中不去空格
  const clipNick = (e) => {
    if (!(e && e.isComposing) && cpLen(nickIn.value) > MAX_NICK) nickIn.value = Array.from(nickIn.value).slice(0, MAX_NICK).join('');
  };
  nickIn.addEventListener('input', clipNick); nickIn.addEventListener('compositionend', () => clipNick());

  function flash(text, bad = true) {
    msg.textContent = text; msg.className = 'chat-msg show' + (bad ? ' bad' : '');
    clearTimeout(msgTimer); msgTimer = setTimeout(() => { msg.className = 'chat-msg'; }, 3200);
  }
  function setState(s) {
    state = s; live.className = 'chat-live ' + s; live.textContent = s === 'live' ? '● ' + T('chatLive') : s === 'down' ? '' : '○ ' + T('chatOff');
    renderPlaceholder();
  }
  function renderPlaceholder() {
    const ph = list.querySelector('.chat-ph');
    const text = state === 'down' && !items.size ? T('chatDown') : state === 'loading' && !items.size ? T('chatLoading') : !items.size ? T('chatEmpty') : '';
    if (!text) { ph && ph.remove(); return; }
    if (ph) ph.textContent = text; else { const d = document.createElement('div'); d.className = 'chat-ph'; d.textContent = text; list.appendChild(d); }
  }
  const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const fmtTime = (iso) => {
    const d = new Date(iso); if (isNaN(d)) return '';
    const n = new Date(), sec = Math.max(0, (n - d) / 1000);
    if (sec < 60) return T('justNow');
    if (sec < 3600) return T('minAgo', Math.floor(sec / 60));
    const sameDay = d.toDateString() === n.toDateString();
    const yest = new Date(n.getFullYear(), n.getMonth(), n.getDate() - 1).toDateString() === d.toDateString();
    if (sameDay) return T('hourAgo', Math.floor(sec / 3600));
    if (yest) return T('yesterday');
    const year = d.getFullYear() !== n.getFullYear();
    return _lang === 'en' ? `${MON[d.getMonth()]} ${d.getDate()}${year ? ', ' + d.getFullYear() : ''}` : `${year ? d.getFullYear() + '/' : ''}${d.getMonth() + 1}/${d.getDate()}`;
  };
  // 悬停/长按仍显示完整日期时间（含年份与时区，按当前语言）
  const fullTime = (iso) => { const d = new Date(iso); if (isNaN(d)) return ''; try { return d.toLocaleString(_lang === 'en' ? 'en-US' : 'zh-CN', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZoneName: 'short' }); } catch { return d.toString(); } };
  function refreshTimes() {
    if (document.hidden) return;
    list.querySelectorAll('time.cm-time').forEach(el => { const t = fmtTime(el.dateTime); if (el.textContent !== t) el.textContent = t; });
  }
  setInterval(refreshTimes, 30000); // 相对时间自行刷新；切到后台时暂停
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshTimes(); });
  function row(c) {
    const li = document.createElement('div'); li.className = 'cm ' + c.side + (mine.has(c.id) ? ' mine' : ''); li.dataset.id = c.id;
    const top = document.createElement('div'); top.className = 'cm-top';
    const nick = document.createElement('span'); nick.className = 'cm-nick';
    const nb = document.createElement('bdi'); nb.textContent = c.nick; nick.appendChild(nb); // bdi：昵称里的 RTL 文字不会影响旁边的界面
    if (mine.has(c.id)) nick.appendChild(document.createTextNode(` (${T('chatMe')})`));
    const coin = document.createElement('span'); coin.className = 'cm-coin'; coin.textContent = c.coin;
    top.append(nick, coin);
    if (c.side !== 'neutral') { const sd = document.createElement('span'); sd.className = 'cm-side ' + c.side; sd.textContent = T(c.side === 'bull' ? 'chatSideBull' : 'chatSideBear'); top.append(sd); }
    const tm = document.createElement('time'); tm.className = 'cm-time'; tm.dateTime = c.created_at; tm.textContent = fmtTime(c.created_at); tm.title = fullTime(c.created_at); top.append(tm);
    const body = document.createElement('div'); body.className = 'cm-body'; body.dir = 'auto'; body.textContent = c.body; // 纯文本：不解析 HTML，链接不可点
    li.append(top, body); return li;
  }
  const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  function add(cs, { danmaku = true, fromRest = false } = {}) {
    const stick = nearBottom() || !items.size;
    let added = 0;
    for (const raw of cs) {
      const c = valid(raw);
      if (!c || items.has(c.id)) continue;
      items.set(c.id, c); added++;
      if (fromRest || !lastId || c.id < lastId + 1000) lastId = Math.max(lastId, c.id);
      list.appendChild(row(c));
      if (danmaku) dm.push(c, { mine: mine.has(c.id), tag: tagFor(c) });
    }
    while (items.size > MAX_LIST) { const k = items.keys().next().value; items.delete(k); list.querySelector(`.cm[data-id="${k}"]`)?.remove(); }
    if (added) { renderPlaceholder(); if (stick) list.scrollTop = list.scrollHeight; }
  }
  const tagFor = (c) => (c.coin && c.coin.toUpperCase() !== (getCoin() || '').toUpperCase()) ? c.coin : '';
  function rerender() { nickIn.placeholder = defNick(); list.setAttribute('aria-busy', 'true'); list.replaceChildren(); for (const c of items.values()) list.appendChild(row(c)); renderPlaceholder(); list.scrollTop = list.scrollHeight; requestAnimationFrame(() => list.setAttribute('aria-busy', 'false')); setState(state); syncDmBtns(); }

  // 首次加载 + 断线补齐
  async function load() {
    try {
      const since = Number.isSafeInteger(lastId) && lastId > 0 ? lastId : 0; // 只有整数进 URL 过滤条件
      // 断线期间错过超过 100 条时也取最新的 100 条（页面最多保留 100 条），按时间正序显示
      const q = since ? `comments?select=${COLS}&id=gt.${since}&order=id.desc&limit=${MAX_LIST}` : `comments?select=${COLS}&order=id.desc&limit=${MAX_LIST}`;
      let rows = await rest(q); if (!Array.isArray(rows)) rows = []; rows.reverse();
      const first = !items.size && !since;
      if (first) list.setAttribute('aria-busy', 'true'); // 首屏一次性载入的历史留言不让读屏逐条播报
      add(rows, { danmaku: !first, fromRest: true });
      if (first) requestAnimationFrame(() => list.setAttribute('aria-busy', 'false'));
      if (first) { // 开场把最近 20 条错开飘一遍
        [...items.values()].slice(-REPLAY).forEach((c, i) => setTimeout(() => dm.push(c, { mine: mine.has(c.id), tag: tagFor(c) }), 2500 + i * 700));
      }
      if (state !== 'live') setState(ws && ws.readyState === 1 ? 'live' : 'reconnect');
      return true;
    } catch (e) {
      if (!items.size) setState('down');
      clearTimeout(retryT); retryT = setTimeout(load, 15000);
      return false;
    }
  }

  // Realtime（Phoenix 协议）
  function connect() {
    try { ws && ws.close(); } catch {}
    clearInterval(hb); clearTimeout(probeT); alive = true;
    const sock = ws = new WebSocket(`${SB_URL.replace('https', 'wss')}/realtime/v1/websocket?apikey=${SB_KEY}&vsn=1.0.0`);
    const topic = 'realtime:cw-comments';
    let joined = false;
    const send = (o) => { if (sock.readyState === 1) sock.send(JSON.stringify(o)); };
    sock.onopen = () => {
      const ref = String(++wsRef);
      send({ topic, event: 'phx_join', ref, join_ref: ref, payload: { config: { broadcast: { self: false, ack: false }, presence: { key: '', enabled: false }, postgres_changes: [{ event: 'INSERT', schema: 'public', table: 'comments' }], private: false } } });
      // 上一次心跳之后服务器一条消息都没回、或 25 秒还没订阅成功 → 连接已经“假活”（换网络/手机休眠后常见），主动断开重连
      hb = setInterval(() => { if (!alive || !joined) return dead(sock); alive = false; send({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++wsRef) }); }, 25000);
    };
    sock.onmessage = (e) => {
      if (sock === ws) alive = true; // 任何服务器消息（含心跳回复）都说明连接还活着
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.topic !== topic) return;
      if (m.event === 'phx_reply' && m.payload && m.payload.status === 'ok' && m.payload.response && m.payload.response.postgres_changes) {
        joined = true; backoff = 1000; setState('live'); load(); // 补齐断线期间的留言
      } else if (m.event === 'postgres_changes') {
        // 只接受服务器推送的 public.comments INSERT；广播(broadcast)等其它事件一律忽略，字段再校验一遍
        const d = m.payload && m.payload.data;
        if (d && d.type === 'INSERT' && d.schema === 'public' && d.table === 'comments' && d.record) add([d.record]);
      } else if (m.event === 'phx_error' || m.event === 'phx_close' || (m.event === 'phx_reply' && m.payload && m.payload.status === 'error')) {
        try { sock.close(); } catch {}
      }
    };
    sock.onclose = () => {
      if (sock !== ws) return;
      clearInterval(hb); if (state === 'live') setState('reconnect');
      setTimeout(() => { if (sock === ws) connect(); }, backoff); backoff = Math.min(30000, backoff * 2);
    };
  }

  // 假活连接：不等浏览器的关闭握手（断网时可能要很久），直接走断线重连流程
  function dead(sock) {
    if (sock !== ws) return;
    const f = sock.onclose; sock.onclose = null; try { sock.close(); } catch {} f && f();
  }
  // 网络恢复 / 切回前台：没连上就立刻重连；看似连着就发一次心跳，5 秒内没回复按断线处理
  function revive() {
    if (state === 'down') { clearTimeout(retryT); load(); }
    if (!ws || ws.readyState > 1) { backoff = 1000; connect(); return; }
    if (ws.readyState !== 1) return;
    const sock = ws; alive = false; clearTimeout(probeT);
    try { sock.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++wsRef) })); } catch {}
    probeT = setTimeout(() => { if (sock === ws && !alive) { backoff = 1000; dead(sock); } }, 5000);
  }

  // 发送
  async function post(side) {
    if (!SIDES.has(side)) side = 'neutral';
    let body = clean(input.value, false);
    if (!body) { if (side === 'bull') body = T('chatLongDef'); else if (side === 'bear') body = T('chatShortDef'); else { flash(T('chatEmptyBody')); input.focus(); return; } }
    body = Array.from(body).slice(0, MAX_LEN).join('');
    if (Date.now() < cooldown) { flash(T('chatRate')); return; }
    cooldown = Date.now() + 3000;
    const nick = Array.from(clean(nickIn.value, true) || defNick()).slice(0, MAX_NICK).join('');
    let coin = String(getCoin() || 'BTC').toUpperCase().slice(0, 20); if (!COIN_RE.test(coin)) coin = 'BTC';
    const sentValue = input.value;
    setBusy(true);
    try {
      const r = await rest('comments?select=' + COLS, { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ coin, side, nick, body }) });
      const c = r && r[0];
      if (c) { mine.add(c.id); sessStore.setItem('cw_mine', JSON.stringify([...mine].slice(-50))); add([c], { fromRest: true }); list.scrollTop = list.scrollHeight; }
      // 等待发送期间用户开始写下一条 → 保留新草稿
      if (input.value === sentValue) input.value = '';
      updCnt();
    } catch (e) {
      const m = String(e.message || '');
      flash(m.includes('rate_limited_global') ? T('chatRateG') : m.includes('rate_limited') ? T('chatRate') : T('chatErr'));
      if (!m.includes('rate_limited')) cooldown = 0;
    } finally { setBusy(false); }
  }
  const btns = [...document.querySelectorAll('[data-chat-side]')];
  function setBusy(b) { btns.forEach(x => x.disabled = b); }
  btns.forEach(b => b.addEventListener('click', () => post(b.dataset.chatSide)));
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); post('neutral'); } });
  function updCnt() { const n = Array.from(input.value).length; cnt.textContent = `${n}/${MAX_LEN}`; cnt.classList.toggle('warn', n > MAX_LEN - 20); }
  // maxlength 按 UTF-16 计数（emoji 算 2），这里按字符数截断，与计数器 / 数据库的 140 字一致
  const clip = (e) => {
    if (!(e && e.isComposing) && cpLen(input.value) > MAX_LEN) input.value = Array.from(input.value).slice(0, MAX_LEN).join('');
    updCnt();
  };
  input.addEventListener('input', clip); input.addEventListener('compositionend', () => clip()); updCnt();

  // 弹幕开关
  const dmBtns = [...document.querySelectorAll('[data-dm-tog]')];
  function syncDmBtns() { dmBtns.forEach(b => { b.textContent = '💬 ' + T(dm.on ? 'dmOn' : 'dmOff'); b.classList.toggle('off', !dm.on); b.setAttribute('aria-pressed', dm.on); }); }
  dmBtns.forEach(b => b.addEventListener('click', (e) => { e.stopPropagation(); dm.setOn(!dm.on); syncDmBtns(); }));
  syncDmBtns();

  onLang(rerender);
  setState('loading');
  load().then(() => connect());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) revive(); });
  window.addEventListener('online', revive);
  window.__chat = { dm, items, get state() { return state; } };
}
