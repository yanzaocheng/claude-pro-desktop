// Real Electron, kernel, Bash and BashOutput. Only the model and the update notification are synthetic.
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { startFakeModel } from './fake-model.mjs';

if (process.platform !== 'win32') process.exit(0);
const root = path.resolve(import.meta.dirname, '../..');
const out = path.join(root, '.test-data');
fs.mkdirSync(out, { recursive: true });
const run = fs.mkdtempSync(path.join(out, 'shells-'));
const user = path.join(run, 'user'), project = path.join(run, 'project');
const env = {
  SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, PATH: path.join(process.env.SystemRoot, 'System32'),
  CPD_USER_DATA: user, CLAUDE_PRO_CONFIG_DIR: path.join(user, 'data'), CLAUDE_PRO_IMPORT_FROM: path.join(run, 'empty'),
  HOME: user, USERPROFILE: user, TEMP: run, TMP: run, GIT_CEILING_DIRECTORIES: run,
  APPDATA: path.join(user, 'AppData/Roaming'), LOCALAPPDATA: path.join(user, 'AppData/Local'),
};
for (const dir of [env.CLAUDE_PRO_CONFIG_DIR, env.CLAUDE_PRO_IMPORT_FROM, env.APPDATA, env.LOCALAPPDATA, project]) {
  fs.mkdirSync(dir, { recursive: true });
}

// Gate the second line on the test actually seeing the first, not on how quickly the window opens.
function probe(html) {
  const fs = require('node:fs');
  if (process.cwd() !== __dirname) process.exit(3);
  setTimeout(() => process.exit(2), 120_000);
  const server = require('node:net').createServer(socket => socket.destroy());
  server.listen(0, '127.0.0.1', () => {
    const line = `启动 pid=${process.pid} port=${server.address().port}`;
    console.log(line, html);
    fs.writeFileSync('ready', line + '\n');
    let n = 0;
    setInterval(() => {
      if (fs.existsSync('quit')) process.exit(0);
      if (fs.existsSync('append')) console.log(`追加 ${++n}：${html}`);
    }, 200);
  });
}
const html = '<img src="data:," onerror="window.shellLogExecuted=1">';
fs.writeFileSync(path.join(project, 'shell-probe.cjs'), `(${probe})(${JSON.stringify(html)});`);
const command = `"${process.execPath.replaceAll('\\', '/')}" shell-probe.cjs`;
const serviceName = '启动本地 Node.js 服务';
const ready = path.join(project, 'ready');
const errors = [];
let client, page, model, turn;

async function launch() {
  const exe = process.env.CPD_EXE;
  const args = [`--user-data-dir=${user}`, '--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
  client = await electron.launch(exe ? { executablePath: exe, args, env } : { cwd: root, args: [...args, root], env });
  assert.equal(await client.evaluate(({ app }) => app.getPath('userData')), user);
  page = await client.firstWindow();
  page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(e.message));
  await page.locator('#ncomp textarea').waitFor();
  await page.keyboard.press('Escape');
}

async function api(url, body, denied = false) {
  const { status, data } = await page.evaluate(async ({ url, body }) => {
    const res = await fetch(url, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(20000),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  }, { url, body });
  assert.ok(denied ? [403, 404].includes(status) : status === 200, `${url}: ${status} ${JSON.stringify(data)}`);
  if (denied) assert.doesNotMatch(JSON.stringify(data), /启动 pid=|shellLogExecuted|shell-probe/);
  return data;
}

async function live(peer) {
  assert.ok(peer);
  const old = await page.$('#lsub');
  await page.evaluate(id => { location.hash = `#/live/${id}`; }, peer);
  await old?.waitForElementState('hidden');
  await page.locator('#lsub [data-copy-path]').waitFor({ state: 'attached' });
}

async function ask(name, input) {
  const seq = model.prompts.length + 1;
  turn = { name, input, prompt: `Shell probe ${seq}: ${name}`, done: `Finished ${name} ${seq}.` };
  const box = page.locator('#lcomp textarea');
  await box.fill(turn.prompt);
  await box.press('Enter');
  await page.locator('#log .it-text').filter({ hasText: turn.done }).waitFor({ timeout: 30000 });
  await page.locator('#lcomp [data-stop]').waitFor({ state: 'hidden' });
  const result = turn.result;
  assert.ok(result && !result.is_error, `${name}: ${JSON.stringify(result)}`);
  return typeof result.content === 'string' ? result.content : result.content.map(b => b.text).join('\n');
}

async function until(label, check) {
  for (let i = 0; i < 150; i++) {
    const value = await check();
    if (value) return value;
    await wait(100);
  }
  assert.fail(label);
}

// Signal 0 only tests existence. The PID comes from our own child in the private workspace, never a process list.
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { if (e.code !== 'ESRCH') throw e; return false; }
}
const shells = peer => `/api/live/${peer}/shells`;
const row = uid => `[data-shell-uid="${uid}"]`;
const log = () => page.locator('.shell-detail .shell-log');
const button = action => page.locator(`.shell-detail [data-shell-action=${action}]`);
const close = () => page.locator('.modal-back [data-close]').click();

async function checkLog(line) {
  await log().filter({ hasText: `${line} ${html}` }).waitFor();
  assert.equal(await log().locator('img').count(), 0);
  assert.equal(await page.evaluate(() => window.shellLogExecuted), undefined);
}

async function running(peer, previous) {
  const match = await until('new probe did not report its PID and port', () => {
    const s = fs.existsSync(ready) && fs.readFileSync(ready, 'utf8');
    return s && s.trim() !== previous?.line && /^启动 pid=([1-9]\d*) port=[1-9]\d*\n$/.exec(s);
  });
  const line = match[0].trim(), pid = Number(match[1]);
  assert.ok(alive(pid));
  const { shells: list } = await api(shells(peer));
  assert.equal(list.length, 1, 'history must collapse earlier runs of the same command');
  const { uid, id } = list[0];
  assert.ok(uid);
  assert.match(id, /^bash_\d+$/);
  assert.notEqual(uid, previous?.uid);
  assert.notEqual(id, previous?.id);
  const { shell, text } = await api(`${shells(peer)}/${uid}`);
  assert.deepEqual([shell.peerId, shell.uid, shell.id, shell.status, shell.command], [peer, uid, id, 'running', command]);
  assert.equal(path.resolve(shell.cwd), project);
  assert.ok(text.includes(line), text);
  const global = await api('/api/background-shells');
  assert.deepEqual(global.shells.map(s => [s.peerId, s.uid]), [[peer, uid]]);
  const liveRow = page.locator(`#lbg .bg-row${row(uid)}`);
  await liveRow.waitFor();
  assert.doesNotMatch(await liveRow.innerText(), /bash_\d+/);
  if (!previous) await liveRow.click();
  await page.locator('.shell-detail').getByText(serviceName, { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator('.shell-detail .shell-info').innerText(), /bash_\d+/);
  await checkLog(line); // a restart/start must already have switched the open detail to this run
  if (previous) assert.ok(!(await log().textContent()).includes(previous.line));
  return { uid, id, line, pid };
}

async function confirmAction(name) {
  await Promise.all([
    page.waitForEvent('dialog').then(async d => {
      if (d.type() !== 'confirm' || !d.message().includes(command) || !d.message().includes(project)) {
        await d.dismiss();
        assert.fail(`unexpected dialog on ${name}`);
      }
      await d.accept();
    }),
    button(name).click(),
  ]);
}

async function stop(child) {
  await button('stop').click();
  await until(`probe ${child.pid} survived stop`, () => !alive(child.pid));
  await button('start').waitFor();
  await page.locator(`#lbg ${row(child.uid)}`).waitFor({ state: 'detached' });
  await checkLog(child.line);
  assert.deepEqual((await api('/api/background-shells')).shells, []);
  await close();
}

async function history(peer, child) {
  await page.locator('[data-shell-history]').click();
  const { shells: list } = await api(shells(peer));
  assert.deepEqual(list.map(s => [s.uid, s.status]), [[child.uid, 'killed']]);
  await page.locator('.shell-list').getByText(serviceName, { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator('.shell-list').innerText(), /bash_\d+|自动测试/);
  await page.locator(`.modal-back ${row(child.uid)}`).click();
  await button('start').waitFor();
  await checkLog(child.line);
}

try {
  model = await startFakeModel({ cwd: project, tool({ prompt, result, tools }) {
    if (!turn || (!result && !prompt.includes(turn.prompt))) return 'Unexpected request';
    if (!result && !turn.sent && tools.some(t => t.name === turn.name)) {
      turn.sent = true;
      return { name: turn.name, input: turn.input };
    }
    turn.result = result;
    return turn.done;
  } });
  fs.writeFileSync(path.join(env.CLAUDE_PRO_CONFIG_DIR, 'providers.json'), JSON.stringify({
    fake: { custom: true, protocol: 'anthropic', baseUrl: `http://127.0.0.1:${model.port}`, apiKey: 'local-only', model: 'fake-model', models: [{ id: 'fake-model', window: 200000 }] },
  }));
  fs.writeFileSync(path.join(env.CLAUDE_PRO_CONFIG_DIR, 'settings.json'), JSON.stringify({ model: 'fake/fake-model' }));
  await launch();
  const { peerId: a, sessionId } = await api('/api/live/new', { cwd: project });
  await live(a);
  const check = await ask('Bash', { command: 'echo probe-test && exit 1', description: '执行完整 Python 自动测试与前端检查', run_in_background: true });
  const testId = /\bbash_\d+\b/.exec(check)[0];
  await until('temporary job did not finish', async () => !(await api('/api/background-shells')).shells.length);
  assert.match(await ask('BashOutput', { bash_id: testId }), /probe-test/);
  assert.equal(await page.locator('[data-shell-history]').count(), 0);
  assert.deepEqual((await api(shells(a))).shells, []);
  const result = await ask('Bash', { command, description: serviceName, run_in_background: true, project_service: true });
  const first = await running(a);
  assert.equal(/\bbash_\d+\b/.exec(result)?.[0], first.id);
  fs.writeFileSync(path.join(project, 'append'), '');
  await log().filter({ hasText: `追加 1：${html}` }).waitFor();
  await checkLog(first.line);
  await close();
  const output = await ask('BashOutput', { bash_id: first.id });
  assert.ok(output.includes(first.line) && output.includes('追加 1：'), 'viewing logs consumed BashOutput');

  const { peerId: b } = await api('/api/live/new', { cwd: project });
  assert.notEqual(a, b);
  await live(b);
  assert.deepEqual((await api(shells(b))).shells, []);
  assert.equal(await page.locator(`#lbg ${row(first.uid)}`).count(), 0);
  await api(`${shells(b)}/${first.uid}`, undefined, true);
  await api(`${shells(b)}/${first.uid}/stop`, {}, true);
  assert.equal((await api(`${shells(a)}/${first.uid}`)).shell.status, 'running');
  assert.ok(alive(first.pid));

  // A global management entry is intentional. Only deliver state; never call check, download or install.
  await client.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('cpd:update-state', {
    phase: 'ready', version: '9.9.9', message: '还有后台命令在运行，请等它们结束后再更新。',
  }));
  await page.locator('#versionUpdates').click();
  await page.locator('#updatePopover').getByText('还有后台命令在运行').waitFor();
  await page.locator('#updatePopover [data-manage-shells]').click();
  await page.locator(`.modal-back ${row(first.uid)}`).waitFor();
  assert.doesNotMatch(await page.locator('.shell-list').innerText(), /bash_\d+/);
  await close();

  await live(a);
  await page.locator(`#lbg .bg-row${row(first.uid)}`).click();
  await checkLog(first.line);
  await confirmAction('restart');
  await until(`probe ${first.pid} survived restart`, () => !alive(first.pid));
  const second = await running(a, first);
  await stop(second);
  await history(a, second);
  await confirmAction('start');
  const third = await running(a, second);
  await stop(third);

  await client.close();
  client = null;
  await launch();
  const saved = (await api('/api/sessions')).sessions.find(s => s.id === sessionId);
  assert.ok(saved && path.resolve(saved.cwd) === project, 'missing original conversation');
  const resumed = await api(`/api/sessions/${encodeURIComponent(saved.dir)}/${encodeURIComponent(saved.id)}/open`, {});
  await live(resumed.peerId);
  await history(resumed.peerId, third);
  assert.deepEqual((await api('/api/background-shells')).shells, []);
  assert.deepEqual(errors, []);
  console.log('PASS background shells: log, cursor, ownership, update entry, restart, stop, history and relaunch');
} finally {
  fs.writeFileSync(path.join(project, 'quit'), ''); // failure path; every probe also has its own hard deadline
  model?.close();
  await client?.close();
}
