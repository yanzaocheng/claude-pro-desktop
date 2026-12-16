// A whole turn in the real app, against the fake model: a session started from the page's API, a message sent, the
// model's Write tool run by the kernel, the streamed answer seen in the live feed and on the page. Then what is typed
// in the message box (sent as the page sends it, `literal`) reaches the model as it is: no /command, !command or
// @session is run.
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startFakeModel } from './fake-model.mjs';

const root = path.resolve(import.meta.dirname, '..', '..');
const out = path.join(root, '.test-data');
const run = path.join(out, `chat-${Date.now()}`);
const userData = path.join(run, 'user');
const project = path.join(run, 'project');
fs.mkdirSync(path.join(userData, 'data'), { recursive: true });
fs.mkdirSync(project, { recursive: true });

const model = await startFakeModel({ cwd: project });
fs.writeFileSync(path.join(userData, 'data', 'providers.json'), JSON.stringify({
  fake: { custom: true, name: 'Fake', protocol: 'anthropic', baseUrl: `http://127.0.0.1:${model.port}`, apiKey: 'test', authHeader: 'x-api-key', model: 'fake-model', models: [{ id: 'fake-model', window: 200000 }] },
}));
fs.writeFileSync(path.join(userData, 'data', 'settings.json'), JSON.stringify({ model: 'fake/fake-model', effort: 'high' }));

// CPD_EXE: the packaged app (its folder's Claude Pro.exe) instead of the source checkout
const exe = process.env.CPD_EXE;
const env = { ...process.env, CPD_USER_DATA: userData, CLAUDE_PRO_CONFIG_DIR: path.join(userData, 'data'), CLAUDE_PRO_IMPORT_FROM: path.join(run, 'import') };
const app = await electron.launch(exe ? { executablePath: exe, args: [], env } : { args: [root], cwd: root, env });
let ok = false;
try {
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.waitForLoadState('domcontentloaded');
  const started = await page.evaluate(async (cwd) => {
    const r = await fetch('/api/live/new', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd }) });
    return { status: r.status, body: await r.json() };
  }, project);
  if (started.status !== 200 || !started.body.peerId) throw new Error('start ' + JSON.stringify(started));
  const peerId = started.body.peerId;
  await page.evaluate((id) => { location.hash = `#/live/${id}`; }, peerId);
  await page.waitForTimeout(1500);
  // Leave the panel open through the first turn: its data must arrive without another click.
  const statusButton = page.getByRole('button', { name: '模型状态', exact: true });
  await statusButton.click();
  const panel = page.locator('.model-status');
  await panel.getByText('暂无主请求记录').waitFor();
  await panel.getByText('fake/fake-model', { exact: true }).waitFor();
  // what the live feed streams while the turn runs
  const feed = page.evaluate((id) => new Promise((resolve) => {
    const es = new EventSource(`/api/live/${id}/events`);
    const seen = [];
    const t = setTimeout(() => { es.close(); resolve({ seen, done: false }); }, 30000);
    es.onmessage = (e) => {
      seen.push(e.data.slice(0, 300));
      if (e.data.includes('已写入 hello.txt')) { clearTimeout(t); es.close(); resolve({ seen, done: true }); }
    };
  }), peerId);
  const sent = await page.evaluate(async (id) => (await fetch(`/api/live/${id}/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '请写一个 hello.txt' }) })).json(), peerId);
  const result = await feed;
  const file = path.join(project, 'hello.txt');
  for (let i = 0; i < 20 && !fs.existsSync(file); i++) await page.waitForTimeout(250);
  await page.waitForTimeout(1500);
  await panel.getByText('anthropic', { exact: true }).waitFor();
  const fields = await panel.locator('dt').evaluateAll((labels) => Object.fromEntries(labels.map((dt) => [dt.textContent, dt.nextElementSibling.textContent])));
  assert.equal(fields['请求模型'], 'fake/fake-model');
  assert.equal(fields['档位'], 'high');
  assert.equal(fields['选定模式'], 'high');
  assert.equal(fields['上游回报模型'], 'fake-model');
  assert.equal(fields['输入（未缓存）'], '12');
  assert.equal(fields['输出'], '5');
  assert.match(fields['耗时'], /ms$/);
  assert.equal(fields['发送档位'], 'high');
  assert.equal(fields['上游回报档位'], '未回报');
  assert.equal(fields['推理'], '未知');
  assert.equal(fields['自动压缩阈值'], '190,000');
  assert.equal(fields['剩余预算（估算）'], undefined);
  await page.keyboard.press('Escape');
  await panel.waitFor({ state: 'detached' });
  await page.screenshot({ path: path.join(out, 'chat-live.png') });
  const onPage = await page.evaluate(() => document.body.innerText.includes('已写入 hello.txt'));
  const turnOk = result.done && fs.existsSync(file) && fs.readFileSync(file, 'utf8') === 'hi' && onPage;

  // typed text is a message: each of these must reach the model unchanged, and /clear must not clear the conversation
  const typed = ['/clear', '!echo hacked > typed.txt', '@other hello'];
  const literal = [];
  for (const text of typed) {
    const before = model.prompts.length;
    await page.evaluate(async ({ id, text }) => fetch(`/api/live/${id}/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, literal: true }) }), { id: peerId, text });
    for (let i = 0; i < 60 && model.prompts.length === before; i++) await page.waitForTimeout(250);
    literal.push({ text, asked: model.prompts.slice(before).join(' | ') });
    await page.waitForTimeout(800);
  }
  const literalOk = literal.every((l) => l.asked.includes(l.text)) && !fs.existsSync(path.join(project, 'typed.txt'));
  // and the conversation was not cleared by /clear: the first answer is still on the page
  await page.waitForTimeout(1000);
  const kept = await page.evaluate(() => document.body.innerText.includes('已写入 hello.txt'));
  // the REPL tool runs `process.execPath` as Node: in the app that is the app itself, told to act as Node
  const replBefore = model.prompts.length;
  await page.evaluate(async ({ id }) => fetch(`/api/live/${id}/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '用 node 计算一下', literal: true }) }), { id: peerId });
  let repl = '';
  for (let i = 0; i < 80 && !/REPL 结果 42-\d/.test(repl); i++) {
    await page.waitForTimeout(250);
    repl = await page.evaluate(() => (document.body.innerText.match(/REPL 结果 \S+/) || [''])[0]);
  }
  const replOk = /^REPL 结果 42-24\./.test(repl) && model.prompts.length > replBefore;
  await statusButton.click();
  await panel.waitFor();
  await page.evaluate(() => { location.hash = '#/new'; });
  await panel.waitFor({ state: 'detached' });
  ok = turnOk && literalOk && kept && replOk;
  console.log(JSON.stringify({ sent, streamed: result.done, events: result.seen.length, file: fs.existsSync(file) && fs.readFileSync(file, 'utf8'), onPage, literal, literalOk, kept, repl, replOk, requests: model.seen.length, pageErrors: errors.slice(0, 5) }, null, 1));
} catch (e) {
  console.error(e.stack || e);
} finally {
  await app.close().catch(() => {});
  // The REPL's interpreter runs as the app itself and must end with it (an update's installer waits for every process
  // of the app): it does, as a child of the kernel's job. A guard against starting it detached one day.
  if (ok && process.platform === 'win32') {
    // (not this PowerShell itself, whose command line holds both patterns)
    const cmd = `@(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -like '*claude-pro-repl-node-*' -and $_.CommandLine -like '*${userData.replaceAll("'", "''")}*' }).Count`;
    let left = '';
    for (let i = 0; i < 10 && left !== '0'; i++) {
      left = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { encoding: 'utf8' }).trim();
      if (left !== '0') await new Promise((r) => setTimeout(r, 300));
    }
    console.log(JSON.stringify({ replProcessesAfterQuit: left }));
    ok = left === '0';
  }
  model.close();
  if (!ok) console.error('kernel log:\n' + (fs.existsSync(path.join(userData, 'logs', 'kernel.log')) ? fs.readFileSync(path.join(userData, 'logs', 'kernel.log'), 'utf8').slice(-3000) : '(none)'));
  console.log(ok ? 'PASS chat' : 'FAIL chat');
  process.exit(ok ? 0 : 1);
}
