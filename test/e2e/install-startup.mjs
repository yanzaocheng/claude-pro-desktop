// Inspect the actual NSIS payload outside the source tree, so a missing dependency cannot
// accidentally resolve through the development copy of node_modules. No registry or real install.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { _electron as electron } from 'playwright';
import { extractAll, uncache } from '@electron/asar';

if (process.platform !== 'win32') process.exit(0);
const root = path.resolve(import.meta.dirname, '../..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version;
const archiveTool = process.env.SEVEN_ZIP || path.join(process.env.ProgramFiles, '7-Zip', '7z.exe');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpd-startup-'));
const app = path.join(tmp, 'payload');
const exe = path.join(app, 'Claude Pro.exe');
const local = path.join(tmp, 'local');
const profile = path.join(tmp, 'profile');
const marker = path.join(local, 'claude-pro-desktop-updater', 'installing.pid');
const env = { ...process.env };
for (const name of Object.keys(env)) {
  if (['APPDATA', 'LOCALAPPDATA', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE'].includes(name.toUpperCase())) delete env[name];
}
Object.assign(env, {
  CPD_USER_DATA: profile, APPDATA: profile, LOCALAPPDATA: local, CLAUDE_PRO_CONFIG_DIR: path.join(profile, 'data'),
  CLAUDE_PRO_IMPORT_FROM: path.join(tmp, 'empty'),
});
fs.mkdirSync(path.dirname(marker), { recursive: true });
fs.mkdirSync(profile);

async function checkWindow(phase) {
  const client = await electron.launch({ executablePath: exe, cwd: app, args: [], env, timeout: 15000 });
  try {
    const page = await client.firstWindow({ timeout: 12000 });
    await page.waitForLoadState('domcontentloaded');
    const state = await page.evaluate(() => window.cpd.updates.get());
    assert.equal(state.phase, phase);
    assert.equal(state.current, version);
    if (phase === 'disabled') {
      assert.match(state.message, /覆盖安装/);
      await page.waitForFunction(() => document.querySelector('#versionUpdates .version-signal span')?.textContent === '需修复');
      await page.keyboard.press('Escape');
      await page.evaluate(() => document.querySelector('#versionUpdates').click());
      assert.match(await page.locator('#updatePopover').innerText(), /覆盖安装/);
      const blocked = await page.evaluate(() => window.cpd.updates.install());
      assert.equal(blocked.phase, 'disabled');
    }
    const ping = await page.evaluate(async () => (await fetch('/api/ping')).json());
    assert.ok(ping.ok && ping.version === version);
    if (phase === 'idle') {
      // Intercept only the isolated app's privileged install call. Never execute an installer in tests.
      await page.waitForFunction(() => document.querySelector('#versionUpdates:enabled'));
      await page.keyboard.press('Escape');
      await client.evaluate(({ ipcMain, BrowserWindow }) => {
        const wc = BrowserWindow.getAllWindows()[0].webContents;
        const ready = { phase: 'ready', current: '0.1.5', version: '0.1.6', message: '' };
        ipcMain.removeHandler('cpd:update');
        let installs = 0;
        ipcMain.handle('cpd:update', (_, action) => {
          if (action === 'install') installs++;
          return { ...ready, installs, message: action === 'install' ? '测试：仍有任务' : '' };
        });
        wc.send('cpd:update-state', ready);
      });
      await page.locator('#restartUpdate').waitFor();
      assert.equal((await page.evaluate(() => window.cpd.updates.install())).installs, 0);
      await page.locator('#restartUpdate').click();
      await page.getByText('测试：仍有任务', { exact: true }).waitFor({ timeout: 5000 });
      assert.equal((await page.evaluate(() => window.cpd.updates.get())).installs, 1);
      console.log('PASS packaged preload: trusted click once, no synthetic installation');
    }
  } finally { await client.close(); }
}

try {
  const installer = path.join(root, `dist/Claude-Pro-Setup-${version}.exe`);
  const extract = (...args) => execFileSync(archiveTool, args, { cwd: tmp, env, windowsHide: true, stdio: 'pipe' });
  extract('e', installer, '$PLUGINSDIR/app-64.7z', `-o${tmp}`, '-y');
  extract('x', 'app-64.7z', `-o${app}`, '-y');
  const archive = path.join(app, 'resources/app.asar');
  // Reproduce an incomplete legacy installation separately, then test the unmodified archive.
  extractAll(archive, path.join(app, 'resources/app'));
  uncache(archive);
  fs.renameSync(archive, path.join(tmp, 'original.asar'));
  const dep = path.join(app, 'resources/app/node_modules/electron-updater');
  assert.ok(fs.existsSync(path.join(dep, 'out/main.js')));
  assert.ok(fs.existsSync(path.join(app, 'resources/app/node_modules/semver/package.json')));
  const pending = path.join(tmp, 'waiting-for-copy');
  fs.renameSync(dep, pending);
  // Early shortcut click: an active installer owns the launch. No updater import, kernel or window.
  fs.writeFileSync(marker, String(process.pid));
  const early = spawn(exe, [], { cwd: app, env, stdio: 'ignore', windowsHide: true, timeout: 10000 });
  const [code, signal] = await once(early, 'exit');
  assert.equal(signal, null);
  assert.equal(code, 0);
  assert.equal(fs.existsSync(path.join(profile, 'logs/kernel.log')), false);
  console.log('PASS active install: duplicate launch exits before kernel or updater import');

  // If setup crashed, an abandoned marker is not a permanent lock.
  fs.writeFileSync(marker, String(early.pid));
  await checkWindow('disabled');
  console.log('PASS stale marker and missing updater: usable kernel, repair notice, no installation');
  fs.renameSync(path.join(app, 'resources/app'), path.join(tmp, 'legacy-app'));
  fs.renameSync(path.join(tmp, 'original.asar'), archive);
  fs.unlinkSync(marker);
  await checkWindow('idle');
  console.log('PASS complete NSIS payload: automatic update module loads normally');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}
