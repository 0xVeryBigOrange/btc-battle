// 首屏绘制前先定好语言（与 js/i18n.js 的判断一致：?lang= > 本地保存 > 浏览器语言），
// 这样顶栏的预排版 CSS 能按中/英文分别决定是否换行，加载时币种标签不会先在第一行再跳到第二行。
(function () {
  var l;
  try {
    var q = new URLSearchParams(location.search).get('lang');
    if (q && /^(zh|en)/i.test(q)) l = q.toLowerCase().startsWith('zh') ? 'zh' : 'en';
    if (!l) { var s = null; try { s = localStorage.getItem('cw_lang'); } catch (e) {} if (s === 'zh' || s === 'en') l = s; }
    if (!l) { var n = (navigator.languages && navigator.languages[0]) || navigator.language || 'en'; l = /^zh/i.test(n) ? 'zh' : 'en'; }
  } catch (e) { l = 'zh'; }
  document.documentElement.lang = l === 'zh' ? 'zh-CN' : 'en';
  // 打开的是 BTC/ETH 以外的币时，币种栏多一个标签，超宽屏也放不进一行
  try {
    var c = (new URLSearchParams(location.search).get('coin') || localStorage.getItem('cw_coin') || 'btc').toLowerCase().trim();
    if (c && c !== 'btc' && c !== 'eth') document.documentElement.classList.add('hdr-cur');
  } catch (e) {}
})();
