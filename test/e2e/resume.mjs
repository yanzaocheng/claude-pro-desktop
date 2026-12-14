// A conversation of claude-pro, picked in 设置 → 从 claude-pro 导入 → 选择会话, then continued in the app: its earlier
// messages show on the live page. RESUME_FROM: the .jsonl of a real conversation to use (copied; else a made-up one).
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '..');
const out = path.join(root, '.test-data');
const run = path.join(out, `resume-${Date.now()}`);
const userData = path.join(run, 'user'), theirs = path.join(run, 'claude-pro');
fs.mkdirSync(path.join(userData, 'data'), { recursive: true });

let id, dir, marker;
if (process.env.RESUME_FROM) {
  const src = process.env.RESUME_FROM;
  id = path.basename(src, '.jsonl');
  dir = path.basename(path.dirname(src));
  fs.mkdirSync(path.join(theirs, 'projects', dir), { recursive: true });
  fs.copyFileSync(src, path.join(theirs, 'projects', dir, `${id}.jsonl`));
  const hist = src.replace(/\.jsonl$/, '.history.jsonl.gz');
  if (fs.existsSync(hist)) fs.copyFileSync(hist, path.join(theirs, 'projects', dir, `${id}.history.jsonl.gz`));
  marker = process.env.RESUME_MARKER || 'Electron';
} else {
  id = '7a7a7a7a-1b1b-4c2c-8d3d-4e4e4e4e4e4e';
  dir = 'C--demo';
  marker = '登录模块已经重构完成';
  const line = (o) => JSON.stringify(o) + '\n';
  fs.mkdirSync(path.join(theirs, 'projects', dir), { recursive: true });
  fs.writeFileSync(path.join(theirs, 'projects', dir, `${id}.jsonl`),
    line({ type: 'meta', cwd: run, created: Date.now() - 3600_000 }) +
    line({ type: 'message', message: { role: 'user', content: '帮我重构登录模块' } }) +
    line({ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: marker }] } }));
}

const exe = process.env.CPD_EXE;
const env = { ...process.env, CPD_USER_DATA: userData, CLAUDE_PRO_IMPORT_FROM: theirs };
const app = await electron.launch(exe ? { executablePath: exe, args: [], env } : { args: [root], cwd: root, env });
let ok = false;
try {
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(1200);
  await page.keyboard.press('Escape');
  await page.evaluate(() => { location.hash = '#/settings'; });
  await page.waitForSelector('#impPick', { timeout: 15000 });
  await page.click('#impPick');
  await page.waitForSelector(`#psList input[data-k="${dir}/${id}"]`, { timeout: 30000 });
  const row = await page.locator(`#psList label:has(input[data-k="${dir}/${id}"])`).innerText();
  await page.check(`#psList input[data-k="${dir}/${id}"]`);
  await page.screenshot({ path: path.join(out, 'resume-pick.png') });
  await page.click('#psGo');
  const mine = path.join(userData, 'data', 'projects', dir, `${id}.jsonl`);
  for (let i = 0; i < 40 && !fs.existsSync(mine); i++) await page.waitForTimeout(250);
  const imported = fs.existsSync(mine) && fs.statSync(mine).size === fs.statSync(path.join(theirs, 'projects', dir, `${id}.jsonl`)).size;
  // it is in the app's list, and it goes on in the app
  const listed = await page.evaluate(async ({ id }) => JSON.stringify(await (await fetch('/api/sessions')).json()).includes(id), { id });
  const opened = await page.evaluate(async ({ dir, id }) => {
    const r = await fetch(`/api/sessions/${encodeURIComponent(dir)}/${encodeURIComponent(id)}/open`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    return { status: r.status, body: await r.json() };
  }, { dir, id });
  let shown = false;
  if (opened.body?.peerId) {
    await page.evaluate((p) => { location.hash = `#/live/${p}`; }, opened.body.peerId);
    for (let i = 0; i < 60 && !shown; i++) {
      await page.waitForTimeout(500);
      shown = await page.evaluate((m) => document.body.innerText.includes(m), marker);
    }
    await page.screenshot({ path: path.join(out, 'resume-live.png') });
  }
  ok = imported && listed && shown && !errors.length;
  console.log(JSON.stringify({ row: row.slice(0, 200), imported, listed, opened: { status: opened.status, peerId: opened.body?.peerId, error: opened.body?.error }, shown, errors: errors.slice(0, 5) }, null, 1));
} catch (e) {
  console.error(e.stack || e);
} finally {
  await app.close().catch(() => {});
  if (!ok) console.error('kernel log:\n' + (fs.existsSync(path.join(userData, 'logs', 'kernel.log')) ? fs.readFileSync(path.join(userData, 'logs', 'kernel.log'), 'utf8').slice(-2500) : '(none)'));
  console.log(ok ? 'PASS resume' : 'FAIL resume');
  process.exit(ok ? 0 : 1);
}
