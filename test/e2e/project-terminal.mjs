// Exercise the desktop UI and real PowerShell PTYs, with only temporary workspaces and user data.
import { _electron as electron } from 'playwright';
import { setTimeout as wait } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

if (process.platform !== 'win32') process.exit(0);
const root = path.resolve(import.meta.dirname, '../..');
const out = path.join(root, '.test-data');
fs.mkdirSync(out, { recursive: true });
const run = fs.mkdtempSync(path.join(out, 'terminal-'));
const userData = path.join(run, 'user'), project = path.join(run, "示例 项目 & ' [a]; $()");
const other = path.join(run, 'other-project'), missing = path.join(run, 'moved-project');
const env = { ...process.env, CPD_USER_DATA: userData, CLAUDE_PRO_CONFIG_DIR: path.join(userData, 'data'),
  CLAUDE_PRO_IMPORT_FROM: path.join(run, 'empty'), HOME: userData, USERPROFILE: userData,
  APPDATA: path.join(userData, 'AppData/Roaming'), LOCALAPPDATA: path.join(userData, 'AppData/Local'),
  GIT_CEILING_DIRECTORIES: run, ANTHROPIC_API_KEY: 'local-only', OPENAI_API_KEY: 'local-only' };
for (const dir of [env.CLAUDE_PRO_CONFIG_DIR, env.APPDATA, env.LOCALAPPDATA, path.join(project, 'dist'), other, missing]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(path.join(project, 'dist', 'example.txt'), 'test file');
fs.writeFileSync(path.join(env.CLAUDE_PRO_CONFIG_DIR, 'providers.json'), JSON.stringify({
  demo: { custom: true, protocol: 'anthropic', baseUrl: 'http://127.0.0.1:1', apiKey: 'local-only', model: 'demo', models: [{id:'demo'}] },
}));
fs.writeFileSync(path.join(env.CLAUDE_PRO_CONFIG_DIR, 'settings.json'), JSON.stringify({ model: 'demo/demo' }));
fs.writeFileSync(path.join(env.CLAUDE_PRO_CONFIG_DIR, 'workspaces.json'), JSON.stringify({
  dirs: [project, other, missing].map((cwd, i) => ({ cwd, added: 3 - i })),
}));

async function waitForExit(pid) {
  for (let i = 0; i < 80; i++) {
    try { process.kill(pid, 0); } // existence check only; never terminate a process from the test
    catch (e) { if (e.code === 'ESRCH') return; throw e; }
    await wait(100);
  }
  assert.fail(`PowerShell PID ${pid} is still running`);
}

const exe = process.env.CPD_EXE;
const client = await electron.launch(exe ? { executablePath: exe, args: [], env } : { args: [root], cwd: root, env });
try {
  const page = await client.firstWindow();
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const composer = page.locator('#ncomp textarea');
  const terminal = page.locator('[data-h=terminal]');
  const wb = page.locator('.wb:not([hidden])');
  const panel = wb.locator('.wb-panel');
  const tabs = wb.locator('.wb-ptabs .wb-tab');
  const term = wb.locator('.term:not([hidden])');
  const rows = term.locator('.xterm-rows');
  const focused = () => term.locator('.xterm-helper-textarea:focus').waitFor({ state: 'attached' });
  const hidden = () => panel.waitFor({ state: 'hidden' });
  const shortcut = () => page.keyboard.press('Control+Backquote');

  async function choose(cwd) {
    await page.locator('#ndir').click();
    await page.locator('.pop').getByText(path.basename(cwd), { exact: true }).click();
    assert.equal(await page.locator('.dock-title').textContent(), cwd);
  }
  async function enter(line) {
    await rows.filter({ hasText: '>' }).waitFor(); // initial PowerShell prompt
    await focused();
    // Use a physical key pair first: the previous tab can have lost focus while
    // Ctrl+Shift was still held, in which case xterm ignores a bare CDP input event.
    await page.keyboard.type(line[0]);
    await page.keyboard.insertText(line.slice(1));
    await page.keyboard.press('Enter');
  }
  let seq = 0;
  async function probe(cwd) {
    // Never write relative to a possibly wrong $PWD. Only record environment names, not values.
    const file = path.join(run, `probe-${++seq}.json`);
    const data = `@{cwd=$PWD.Path;pid=$PID;redirected=[Console]::IsInputRedirected;` +
      `leaks=@(Get-ChildItem Env: -Name | Where-Object {$_ -match '^(CPD_|CLAUDE_PRO_|ELECTRON_|NODE_OPTIONS$|ANTHROPIC_API_KEY$|OPENAI_API_KEY$|TENCENT(CLOUD)?_SECRET_)'})}`;
    // The split marker can only appear after executing the command, not in its echo.
    await enter(`[IO.File]::WriteAllText('${file.replaceAll("'", "''")}', (${data} | ConvertTo-Json)); 'pro'+'be-${seq}!'`);
    await rows.filter({ hasText: `probe-${seq}!` }).waitFor();
    const { pid, ...info } = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(info, { cwd: fs.realpathSync.native(cwd), redirected: false, leaks: [] });
    assert.ok(Number.isInteger(pid) && pid > 0);
    return pid;
  }

  await composer.waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(cwd => window.cpd.openProjectTerminal(cwd, 80, 24, () => {}), project), null);
  await page.locator('[data-dock-toggle]').first().click();
  await wb.locator('.ft-list').getByText('dist', { exact: true }).click();
  await wb.locator('.ft-list').getByText('example.txt', { exact: true }).click();
  await wb.locator('.cm-content').getByText('test file', { exact: true }).waitFor();
  assert.equal(await page.locator('.dock-title').textContent(), project);
  await terminal.click();
  const first = await probe(project);
  assert.equal(await tabs.count(), 1);
  await page.keyboard.press('Control+r');
  await page.keyboard.press('Control+c');
  await enter("'res'+'umed: '+$PID");
  await rows.filter({ hasText: `resumed: ${first}` }).waitFor();
  // Outside the terminal F5 reloads the page, which would end every shell: it asks first.
  await composer.click();
  let asked = '';
  page.once('dialog', dialog => { asked = dialog.message(); dialog.dismiss(); });
  await page.keyboard.press('F5');
  await page.waitForTimeout(300);
  assert.match(asked, /1 个终端/);
  await terminal.click(); await hidden();
  await terminal.click(); await focused();
  assert.equal(await probe(project), first);

  const split = wb.locator('.wb-hsplit');
  await split.hover();
  const { x, y, width } = await split.boundingBox();
  const before = (await panel.boundingBox()).height;
  await page.mouse.down();
  await page.mouse.move(x + width / 2, y - 60, { steps: 5 });
  await page.mouse.up();
  assert.ok((await panel.boundingBox()).height > before + 20, 'dragging up grows the terminal');
  await panel.locator('[data-p=max]').click();
  assert.equal(await wb.locator('.wb-editors').isVisible(), false);
  await panel.locator('[data-p=max]').click();
  await split.waitFor();

  await terminal.click(); await hidden();
  await terminal.click(); await panel.waitFor();
  await composer.click();
  await shortcut(); await focused();
  await shortcut(); await hidden();
  await shortcut(); await focused();
  await panel.locator('[data-p=hide]').click(); await hidden();
  await page.locator('[data-h=close]').click();
  await page.locator('[data-show-terminal]').click();
  assert.equal(await probe(project), first);

  await page.keyboard.press('Control+Shift+Backquote');
  await tabs.nth(1).waitFor();
  const second = await probe(project);
  assert.notEqual(second, first);
  await enter("Clear-Host; 'Power'+'Shell PID: '+$PID");
  await rows.filter({ hasText: `PowerShell PID: ${second}` }).waitFor();
  await page.screenshot({ path: path.join(out, 'terminal-workspace.png') });
  await tabs.nth(1).locator('.wb-tab-x').click();
  await waitForExit(second);
  assert.equal(await tabs.count(), 1);

  await panel.locator('[data-p=new]').click();
  await tabs.nth(1).waitFor();
  const exiting = await probe(project);
  assert.notEqual(exiting, first);
  await enter('exit 7');
  await panel.filter({ hasText: '进程已结束（退出码 7）' }).waitFor();
  await term.locator('[data-p=restart]').click();
  await enter("'restart'+'ed: '+$PID");
  await rows.filter({ hasText: 'restarted: ' }).waitFor();
  assert.equal(await tabs.count(), 2);
  await tabs.first().click();
  assert.equal(await probe(project), first);

  await choose(other);
  assert.equal(await tabs.count(), 0);
  await terminal.click();
  const another = await probe(other);
  assert.notEqual(another, first);
  fs.rmdirSync(missing); // still listed in the new-conversation page's recent directories
  await choose(missing);
  await terminal.click();
  await term.getByText('项目目录不存在或无法访问，请重新选择。').waitFor();
  assert.ok(await terminal.isEnabled());
  assert.equal(await wb.locator('.wb-ptabs .ended').count(), 1);

  await choose(project);
  await tabs.first().click();
  assert.equal(await probe(project), first);
  await page.reload();
  await Promise.all([waitForExit(first), waitForExit(another)]);
  await composer.waitFor();
  await page.locator('#sideMe').click();
  await page.locator('[data-nav=sessions]').click();
  await terminal.waitFor({ state: 'hidden' });
  assert.deepEqual(errors, []);
  console.log('PASS embedded PowerShell: workspace, PTY, resize, shortcuts, tabs, directory checks and cleanup');
} catch (error) {
  await client.windows()[0]?.screenshot({ path: path.join(out, 'terminal-failure.png') }).catch(() => {});
  throw error;
} finally { await client.close(); }
