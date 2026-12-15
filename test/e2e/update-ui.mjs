// node test/e2e/update-ui.mjs — this file doubles as Electron's entry point. No production main/preload,
// kernel, network, updater, user data, or real workspace: only the renderer and the bundled CodeMirror.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const origin = 'app://claude-pro/';

async function fixture({ app, BrowserWindow, protocol, session }) {
  app.setPath('userData', process.env.CPD_USER_DATA);
  protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
  await app.whenReady();
  session.defaultSession.webRequest.onBeforeRequest(({ url }, done) => done({ cancel: !url.startsWith(origin) && url !== 'about:blank' }));
  const api = {
    ping: { version: '0.1.2' }, sessions: { sessions: [], live: [] }, providers: { gateway: { connected: true } },
    projects: { projects: [] }, settings: { entries: [], files: {} }, 'desktop/import': { found: false, dir: 'mock' },
    'fs/list': { entries: [] }, 'fs/lists': {}, 'git/status': { repo: false },
    'fs/read': { text: 'original', mtime: 1, encoding: 'utf8' }, 'fs/write': { mtime: 2 }, 'fs/stat': { exists: true, mtime: 1 },
  };
  const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };
  protocol.handle('app', ({ url }) => {
    const name = new URL(url).pathname.slice(1);
    if (name === 'api/workspace/events') return new Response(null, { status: 204 });
    if (name.startsWith('api/')) return Response.json(api[name.slice(4)] ?? {}, { status: Object.hasOwn(api, name.slice(4)) ? 200 : 404 });
    const file = !name ? 'page.html' : name === 'favicon.svg' ? 'logo.svg' : name;
    if (!/^(?:page\.html|logo\.svg|(?:app|updates)\.css|(?:js|vendor)\/[\w-]+\.js)$/.test(file)) return new Response(null, { status: 404 });
    return new Response(fs.readFileSync(path.join(root, 'src/web', file)), { headers: {
      'content-type': mime[path.extname(file)] + '; charset=utf-8',
      'content-security-policy': "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'",
    } });
  });
  const win = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: { sandbox: true, contextIsolation: true, spellcheck: false, backgroundThrottling: false } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  await win.loadURL('about:blank');
}

function mockBridge() {
  if (location.search === '?noBridge') return;
  let state = { current: '0.1.2', phase: 'idle', version: null, notes: '', progress: 0, transferred: 0, total: 0,
    lastChecked: 0, message: '', autoCheck: true, autoDownload: false };
  const listeners = new Set();
  const mock = window.mock = {
    calls: [], fail: location.search === '?failGet' ? 'get' : '', listeners,
    emit(patch) { state = { ...state, message: '', ...patch }; for (const fn of listeners) fn({ ...state }); },
  };
  async function call(method, patch = {}) {
    mock.calls.push([method, patch]);
    if (mock.fail === method) { mock.fail = ''; throw new Error('模拟失败 <img>'); }
    if (method === 'get' && location.search === '?slow') return new Promise(resolve => { const old = state; mock.resolve = () => resolve(old); });
    if (method === 'install' && mock.holdInstall) await new Promise(resolve => { mock.resolve = resolve; });
    state = { ...state, ...patch };
    return { ...state };
  }
  window.cpd = { updates: {
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    get: () => call('get'), check: () => call('check', { phase: 'checking', message: '' }),
    configure: patch => call('configure', patch), download: () => call('download', { phase: 'downloading', message: '' }),
    install: () => call('install', mock.installResult || { phase: 'ready', message: '仍有任务运行，请先结束任务。' }),
  } };
}

async function test(app) {
  const page = await app.firstWindow();
  const errors = [];
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(mockBridge);
  const card = page.locator('#updateCard');
  const action = method => card.locator(`[data-update="${method}"]`);
  const badge = page.locator('#sideMe .update-badge');
  const trigger = page.locator('#versionUpdates');
  const version = page.locator('#brandVersion');
  const restart = page.locator('#restartUpdate');
  const signal = trigger.locator('.version-signal');
  const popup = page.locator('#updatePopover');
  const quick = method => popup.locator(`[data-update="${method}"]`);
  const close = popup.getByRole('button', { name: '关闭更新面板' });
  const notes = '<img src=x onerror=alert(1)>\n**纯文本** ' + 'x'.repeat(600);
  const emit = patch => page.evaluate(p => mock.emit(p), patch);
  const fail = method => page.evaluate(m => { mock.fail = m; }, method);
  const installs = () => page.evaluate(() => mock.calls.filter(([m]) => m === 'install').length);
  const dirty = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents
    .executeJavaScript('import("/js/dock.js").then(m => m.hasUnsavedEditors())'));
  const visit = async query => {
    await page.goto(`${origin}${query}#/settings`);
    await card.getByText('关于与更新').waitFor();
    await page.locator('#importBox').waitFor();
  };
  const checkBrand = async () => {
    assert.equal(await page.locator('.brand').evaluate(el => [el, ...el.querySelectorAll('button, .brand-ver')]
      .every(n => n.scrollWidth <= n.clientWidth)), true);
  };

  // Background download, without ever opening Settings or the version popover.
  await page.goto(`${origin}?once#/sessions`);
  await page.locator('#q').waitFor();
  for (const phase of ['idle', 'checking', 'current', 'available', 'downloading', 'error', 'disabled']) {
    await emit({ phase, version: '0.1.4', progress: 100 });
    assert.equal(await restart.isVisible(), false, phase);
    await checkBrand();
  }
  await emit({ phase: 'downloading', progress: 99 });
  await emit({ phase: 'ready', progress: 100, notes });
  assert.equal(await restart.innerText(), '重启更新');
  assert.equal(await restart.isEnabled(), true);
  assert.equal(await restart.evaluate(el => el.parentElement === document.querySelector('#versionUpdates').parentElement), true);
  assert.equal(await popup.isVisible(), false);
  assert.equal(await card.count(), 0);
  await checkBrand();
  await page.mouse.move(600, 400);
  await page.screenshot({ path: path.join(root, '.test-data/restart-once.png'), clip: { x: 0, y: 0, width: 560, height: 360 } });
  await restart.evaluate(el => el.click());
  assert.equal(await installs(), 0);
  await page.evaluate(() => { mock.holdInstall = true; });
  await restart.click();
  assert.equal(await installs(), 1);
  assert.equal(await restart.isDisabled(), true);
  assert.equal(await popup.isVisible(), false);
  await page.evaluate(() => { mock.holdInstall = false; mock.resolve(); });
  await quick('install').waitFor();
  assert.match(await popup.innerText(), /仍有任务运行/);
  assert.equal(await quick('install').isEnabled(), true);
  await quick('install').evaluate(el => el.click());
  assert.equal(await installs(), 1);
  await checkBrand();
  await close.click();
  await fail('install');
  await restart.press('Enter');
  assert.equal(await installs(), 2);
  assert.match(await popup.innerText(), /重启更新失败：模拟失败 <img>/);
  assert.equal(await popup.locator('img').count(), 0);
  assert.equal(await quick('install').isVisible(), true);
  await close.click();
  await version.click();
  assert.equal(await popup.locator('.update-notes div').textContent(), notes);
  assert.equal(await installs(), 2);
  await close.click();
  await page.evaluate(() => { mock.installResult = { phase: 'installing', message: '' }; });
  await restart.click();
  assert.equal(await restart.isVisible(), false);
  assert.equal(await popup.isVisible(), false);
  await emit({ phase: 'error', message: '安装失败，请重新检查。' });
  assert.match(await popup.innerText(), /安装失败/);
  assert.equal(await quick('check').innerText(), '重试检查');
  assert.equal(await restart.isVisible(), false);
  assert.equal(await installs(), 3);
  assert.equal(await card.count(), 0);

  // Start on a real non-settings route. No settings card has ever been mounted in this document.
  await page.goto(`${origin}#/sessions`);
  await page.locator('#q').fill('保留会话过滤条件');
  assert.equal(await version.innerText(), 'v0.1.2');
  await trigger.focus();
  await page.keyboard.press('Enter');
  await quick('check').waitFor();
  assert.equal(await trigger.getAttribute('aria-expanded'), 'true');
  assert.equal(await close.evaluate(el => el === document.activeElement), true);
  await page.keyboard.press('Escape');
  assert.equal(await trigger.evaluate(el => el === document.activeElement), true);
  assert.equal(await popup.isVisible(), false);
  await version.click();
  await quick('check').click();
  assert.match(await popup.innerText(), /正在检查/);
  await emit({ phase: 'available', version: '0.1.3', notes });
  assert.match(await signal.innerText(), /新版/);
  assert.equal(await popup.locator('.update-notes div').textContent(), notes);
  assert.equal(await popup.locator('img').count(), 0);
  await page.locator('#q').click();
  assert.equal(await popup.isVisible(), false);
  await signal.locator('svg').click();
  await fail('download');
  await quick('download').click();
  assert.match(await popup.innerText(), /下载更新失败：模拟失败 <img>/);
  assert.equal(await popup.locator('img').count(), 0);
  assert.equal(await quick('download').innerText(), '重试下载');
  await quick('download').click();
  await emit({ phase: 'downloading', progress: 42, transferred: 430, total: 1024 });
  assert.equal(await signal.innerText(), '42%');
  assert.equal(await popup.locator('progress').evaluate(el => el.value), 42);
  assert.match(await popup.innerText(), /42% · 430 B \/ 1.0 KB/);
  await close.click();
  await emit({ progress: 69 });
  assert.equal(await signal.innerText(), '69%');
  await emit({ phase: 'error', message: '下载中断，请重试。' });
  assert.match(await signal.innerText(), /异常/);
  await version.click();
  assert.match(await popup.innerText(), /下载中断/);
  assert.equal(await quick('download').isVisible(), false);
  await quick('check').click();
  assert.deepEqual(await page.evaluate(() => mock.calls.map(([m]) => m)), ['get', 'check', 'download', 'download', 'check']);
  await emit({ phase: 'ready', version: '0.1.4', notes });
  assert.equal(await installs(), 0);
  await page.keyboard.press('Control+b');
  await page.locator('#sideShow').waitFor();
  assert.equal(await popup.isVisible(), false);
  assert.equal(await restart.isVisible(), false);
  await page.locator('#sideShow').click();
  await page.setViewportSize({ width: 320, height: 580 });
  await page.locator('#menuBtn').click();
  await restart.waitFor();
  await checkBrand();
  await version.click();
  await quick('install').waitFor();
  for (const theme of ['dark', 'light']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    assert.equal(await popup.evaluate(el => {
      const r = el.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
    }), true);
  }
  await page.keyboard.press('Escape');
  assert.equal(await popup.isVisible(), false);
  assert.equal(await page.locator('#menuBtn').getAttribute('aria-expanded'), 'true');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.locator('#sideHide').waitFor();
  await emit({ phase: 'ready', version: '0.1.4', notes: '在侧栏查看版本和下载进度。\n重启前会检查工作区内未保存的修改。' });
  await version.click();
  assert.match(await popup.innerText(), /已下载，等待重启[\s\S]*当前版本 v0\.1\.2[\s\S]*可用版本 v0\.1\.4/);
  assert.match(await popup.innerText(), /在侧栏查看版本和下载进度/);
  assert.equal(await restart.isVisible(), true);
  assert.equal(await signal.isVisible(), false);
  assert.equal(await version.evaluate(el => el.scrollWidth <= el.clientWidth), true);
  const box = await popup.boundingBox();
  assert.ok(box.y >= 40 && box.y < 90 && box.x < 80);
  await quick('later').click();
  assert.equal(await restart.isVisible(), false);
  assert.equal(await popup.isVisible(), false);
  assert.equal(await badge.isVisible(), false);
  assert.equal(await signal.innerText(), '');
  assert.equal(await installs(), 0);
  await version.click();
  await fail('install');
  await quick('install').click();
  assert.match(await popup.innerText(), /重启更新失败/);
  await quick('install').click();
  assert.equal(await installs(), 2);
  assert.match(await popup.innerText(), /仍有任务运行/);
  await emit({ phase: 'installing' });
  assert.equal(await quick('install').isVisible(), false);
  assert.equal(await page.evaluate(() => location.hash), '#/sessions');
  assert.equal(await page.locator('#q').inputValue(), '保留会话过滤条件');
  assert.equal(await card.count(), 0);
  assert.equal(await page.evaluate(() => mock.listeners.size), 1);

  await visit('?noBridge');
  assert.equal(await trigger.isDisabled(), true);
  assert.equal(await restart.isVisible(), false);
  assert.match(await card.innerText(), /当前版本 v0\.1\.2[\s\S]*不支持/);
  assert.equal(await card.locator('button:visible').count(), 0);
  await visit('?slow');
  await emit({ phase: 'available', version: '0.1.3' });
  await page.evaluate(() => mock.resolve());
  await action('download').waitFor();
  await visit('?failGet');
  await version.click();
  assert.match(await popup.innerText(), /读取更新状态失败/);
  assert.equal(await quick('get').isVisible(), true);
  await close.click();
  assert.match(await card.innerText(), /读取更新状态失败/);
  await action('get').click();
  await fail('configure');
  const autoCheck = card.getByRole('switch', { name: '自动检查更新' });
  await autoCheck.click();
  assert.match(await card.innerText(), /保存更新设置失败/);
  assert.equal(await autoCheck.isChecked(), true);
  await autoCheck.click();
  await card.getByRole('switch', { name: '自动下载更新' }).click();
  assert.deepEqual(await page.evaluate(() => mock.calls.slice(-2)), [['configure', { autoCheck: false }], ['configure', { autoDownload: true }]]);
  await fail('check');
  await action('check').click();
  assert.match(await card.innerText(), /检查更新失败/);
  await action('check').click();
  assert.match(await card.innerText(), /正在检查/);
  await emit({ phase: 'current', lastChecked: Date.now() });
  assert.match(await card.innerText(), /已是最新版本[\s\S]*上次检查/);

  await page.evaluate(() => { location.hash = '#/sessions'; });
  await card.waitFor({ state: 'detached' });
  await emit({ phase: 'available', version: '0.1.3', notes });
  assert.equal(await badge.innerText(), '有更新');
  await page.locator('#sideMe').click();
  await page.locator('#nav [data-nav=settings] .update-badge').click();
  await action('download').waitFor();
  assert.equal(await card.locator('.update-notes div').textContent(), notes);
  assert.equal(await card.locator('img').count(), 0);
  assert.equal(await page.evaluate(() => mock.listeners.size), 1);
  await action('later').click();
  assert.equal(await badge.isVisible(), false);
  assert.equal(await action('download').isVisible(), true);
  await fail('download');
  await action('download').click();
  assert.equal(await action('download').innerText(), '重试下载');
  await action('download').click();
  await emit({ phase: 'downloading', progress: 42, transferred: 430, total: 1024 });
  assert.equal(await card.locator('progress').evaluate(el => el.value), 42);
  assert.match(await card.innerText(), /42% · 430 B \/ 1.0 KB/);
  await emit({ phase: 'error', message: '网络异常，请重试。' });
  assert.match(await card.innerText(), /重试检查[\s\S]*网络异常/);
  await action('check').click();
  assert.equal(await page.evaluate(() => mock.calls.at(-1)[0]), 'check');
  await emit({ phase: 'ready', version: '0.1.4' });
  assert.equal(await badge.innerText(), '待重启');
  await page.locator('#themeToggle').click();
  await page.setViewportSize({ width: 320, height: 720 });
  for (const theme of ['dark', 'light']) {
    await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
    assert.equal(await card.evaluate(el => [el, el.querySelector('.update-notes div'), el.closest('main')].every(n => n.scrollWidth <= n.clientWidth)), true);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  await action('later').click();
  assert.equal(await badge.isVisible(), false);
  assert.equal(await installs(), 0);

  // Edit a genuine CodeMirror tab, then hide it behind another tab and another workspace.
  await page.evaluate(async () => {
    window.dock = await import('/js/dock.js');
    dock.setDockWorkspace('/mock/a'); dock.openFile('/mock/a/draft.txt');
  });
  await page.locator('.cm-content').click();
  await page.keyboard.type('draft');
  await page.locator('.wb-tab.dirty').waitFor();
  await page.evaluate(() => { dock.openFile('/mock/a/other.txt'); dock.setDockWorkspace('/mock/b'); dock.setDockWorkspace(null); });
  assert.equal(await dirty(), true);
  await emit({ phase: 'ready', version: '0.1.5' });
  await restart.click();
  assert.match(await popup.innerText(), /未保存.*请先保存/);
  assert.equal(await quick('install').isVisible(), true);
  assert.equal(await installs(), 0);
  await close.click();
  await version.click();
  await quick('install').click();
  assert.match(await popup.innerText(), /未保存.*请先保存/);
  assert.equal(await installs(), 0);
  await close.click();
  await action('install').click();
  assert.match(await card.innerText(), /未保存.*请先保存/);
  assert.equal(await installs(), 0);
  await page.evaluate(() => { dock.setDockWorkspace('/mock/a'); dock.openFile('/mock/a/draft.txt'); });
  await page.locator('.ed:visible [data-act=save]').click();
  await page.locator('.wb-tab.dirty').waitFor({ state: 'detached' });
  await page.evaluate(() => dock.setDockWorkspace(null));
  assert.equal(await dirty(), false);
  await action('install').evaluate(el => el.click());
  assert.equal(await installs(), 0);
  await fail('install');
  await action('install').click();
  assert.match(await card.innerText(), /重启更新失败/);
  await action('install').click();
  assert.match(await card.innerText(), /仍有任务运行/);
  await emit({ phase: 'installing' });
  assert.equal(await action('install').isVisible(), false);
  await emit({ phase: 'disabled', version: null, notes: '', message: '开发环境已禁用更新' });
  assert.match(await card.innerText(), /开发环境已禁用更新/);
  assert.equal(await card.locator('button:visible').count(), 0);
  assert.equal(await autoCheck.isDisabled(), true);
  assert.equal(await installs(), 2);
  assert.deepEqual(errors, []);
}

if (process.versions.electron) {
  // Electron emits ready only after the ESM entry point finishes evaluating.
  fixture(await import('electron')).catch(error => { console.error(error); process.exit(1); });
} else {
  const { _electron: electron } = await import('playwright');
  const base = path.join(root, '.test-data');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'update-ui-'));
  const userData = path.join(dir, 'user');
  const env = { ...process.env, CPD_USER_DATA: userData, CLAUDE_PRO_CONFIG_DIR: path.join(dir, 'config'), CLAUDE_PRO_IMPORT_FROM: path.join(dir, 'import') };
  for (const folder of [userData, env.CLAUDE_PRO_CONFIG_DIR, env.CLAUDE_PRO_IMPORT_FROM]) fs.mkdirSync(folder);
  const app = await electron.launch({ cwd: root, env, timeout: 15000,
    args: [`--user-data-dir=${userData}`, '--disable-background-networking', '--no-proxy-server', import.meta.filename] });
  try {
    await test(app);
    console.log('PASS update-ui: isolated Electron, one-click restart, version popover, settings, responsive UI, workspace draft guard');
  } finally {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(win => win.destroy())).catch(() => {});
    await app.close();
  }
}
