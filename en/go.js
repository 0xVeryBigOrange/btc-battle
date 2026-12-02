// 把访问者送到英文版主页面（保留其它查询参数）；爬虫不会跑这段脚本，只会读本页的英文 Open Graph / Twitter 标签
const u = new URL('../', location.href);
const q = new URLSearchParams(location.search);
q.set('lang', 'en');
u.search = q.toString();
location.replace(u.pathname + u.search + location.hash);
