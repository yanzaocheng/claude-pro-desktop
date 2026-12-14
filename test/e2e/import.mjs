// 设置 → 从 claude-pro 导入, in the real app, from a made-up claude-pro folder: the card lists what there is, the button
// copies it, the provider shows up afterwards.
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '..');
const out = path.join(root, '.test-data');
const run = path.join(out, `import-${Date.now()}`);
const userData = path.join(run, 'user'), theirs = path.join(run, 'claude-pro');
const put = (rel, data) => { const f = path.join(theirs, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data)); };
put('providers.json', { deepseek: { apiKey: 'sk-test', model: 'deepseek-chat', models: [{ id: 'deepseek-chat' }] } });
put('CLAUDE.md', '# 导入的指令');
put('skills/demo/SKILL.md', '---\nname: demo\ndescription: 演示技能\n---\nhi');
put('projects/C--work/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl', '{}\n');
fs.mkdirSync(path.join(userData, 'data'), { recursive: true });

const app = await electron.launch({ args: [root], cwd: root, env: { ...process.env, CPD_USER_DATA: userData, CLAUDE_PRO_IMPORT_FROM: theirs } });
let ok = false;
try {
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(1200);
  await page.keyboard.press('Escape');
  await page.evaluate(() => { location.hash = '#/settings'; });
  await page.waitForSelector('#impGo', { timeout: 15000 });
  await page.locator('#importBox').scrollIntoViewIfNeeded();
  const before = await page.locator('#importBox').innerText();
  await page.screenshot({ path: path.join(out, 'import-before.png') });
  await page.click('#impGo');
  await page.waitForFunction(() => document.querySelector('#impResult')?.textContent.includes('已导入'), null, { timeout: 15000 });
  const result = await page.locator('#impResult').innerText();
  await page.screenshot({ path: path.join(out, 'import-after.png') });
  const copied = ['providers.json', 'CLAUDE.md', 'skills/demo/SKILL.md'].every((f) => fs.existsSync(path.join(userData, 'data', f)));
  const sessionsLeft = !fs.existsSync(path.join(userData, 'data', 'projects/C--work/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl'));
  ok = before.includes('deepseek') && before.includes('1 个会话') && result.includes('deepseek') && copied && sessionsLeft && !errors.length;
  console.log(JSON.stringify({ before, result, copied, sessionsLeft, errors }, null, 1));
} catch (e) {
  console.error(e.stack || e);
} finally {
  await app.close().catch(() => {});
  console.log(ok ? 'PASS import' : 'FAIL import');
  process.exit(ok ? 0 : 1);
}
