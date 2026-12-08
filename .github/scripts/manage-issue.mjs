#!/usr/bin/env node
// 根据在线检查结果维护提醒 issue：
//   失败 → 没有未关闭的提醒 issue 就新开一个；已有就在下面追加评论（不重复开）
//   通过 → 如果有未关闭的提醒 issue，留言说明已恢复并关闭
// 只操作带标签 LABEL 且标题以 TITLE 开头的 issue。
import { readFileSync, existsSync } from 'node:fs';

const REPO = process.env.GITHUB_REPOSITORY;
const TOKEN = process.env.GH_TOKEN;
const ALL_OK = process.env.ALL_OK === 'true';
const REPORT_FILE = process.env.REPORT_FILE || 'health-report.md';
const TITLE = 'Crypto War 在线检查失败';
const LABEL = 'online-check';
const SITE = 'https://0xverybigorange.github.io/btc-battle/';
const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID
  ? `${process.env.GITHUB_SERVER_URL}/${REPO}/actions/runs/${process.env.GITHUB_RUN_ID}` : '';

if (!REPO || !TOKEN) { console.error('缺少 GITHUB_REPOSITORY / GH_TOKEN'); process.exit(2); }

async function api(method, path, body) {
  const r = await fetch(`https://api.github.com${path}`, {
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'CryptoWar-HealthCheck', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const txt = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} → HTTP ${r.status}: ${txt.slice(0, 300)}`);
  return txt ? JSON.parse(txt) : null;
}

const report = existsSync(REPORT_FILE) ? readFileSync(REPORT_FILE, 'utf8') : '（没有生成检查报告，检查脚本可能异常退出）';
const footer = `\n\n---\n网站：${SITE}${runUrl ? `　·　[本次运行日志](${runUrl})` : ''}\n_由 GitHub Actions「Crypto War 在线检查」自动发布。_`;

// 确保标签存在
try { await api('GET', `/repos/${REPO}/labels/${encodeURIComponent(LABEL)}`); }
catch { try { await api('POST', `/repos/${REPO}/labels`, { name: LABEL, color: 'd93f0b', description: 'Crypto War 自动在线检查的提醒' }); } catch (e) { console.warn('创建标签失败（忽略）：' + e.message); } }

const open = (await api('GET', `/repos/${REPO}/issues?state=open&labels=${encodeURIComponent(LABEL)}&per_page=100`))
  .filter((i) => !i.pull_request && i.title.startsWith(TITLE))
  .sort((a, b) => a.number - b.number);

if (!ALL_OK) {
  if (!open.length) {
    const body = `自动在线检查发现 Crypto War 有问题，详见下表。恢复正常后，这个 issue 会自动关闭。\n\n${report}${footer}`;
    const issue = await api('POST', `/repos/${REPO}/issues`, { title: TITLE, body, labels: [LABEL] });
    console.log(`已新开提醒 issue #${issue.number}`);
  } else {
    const [main, ...dups] = open;
    await api('POST', `/repos/${REPO}/issues/${main.number}/comments`, { body: `检查仍然失败：\n\n${report}${footer}` });
    console.log(`已在提醒 issue #${main.number} 下追加评论`);
    for (const d of dups) { // 理论上不会出现；万一有重复就合并到最早的那个
      await api('POST', `/repos/${REPO}/issues/${d.number}/comments`, { body: `重复的提醒，后续统一记录在 #${main.number}。` });
      await api('PATCH', `/repos/${REPO}/issues/${d.number}`, { state: 'closed', state_reason: 'not_planned' });
    }
  }
} else if (open.length) {
  for (const i of open) {
    await api('POST', `/repos/${REPO}/issues/${i.number}/comments`, { body: `✅ 检查已恢复正常，自动关闭。\n\n${report}${footer}` });
    await api('PATCH', `/repos/${REPO}/issues/${i.number}`, { state: 'closed', state_reason: 'completed' });
    console.log(`已关闭提醒 issue #${i.number}`);
  }
} else {
  console.log('全部通过，没有未关闭的提醒 issue，无需操作');
}
