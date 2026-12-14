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
    state = { ...state, ...patch };
    return { ...state };
  }
  window.cpd = { updates: {
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    get: () => call('get'), check: () => call('check', { phase: 'checking', message: '' }),
    configure: patch => call('configure', patch), download: () => call('download', { phase: 'downloading', message: '' }),
    install: () => call('install', { phase: 'ready', message: '仍有任务运行，请先结束任务。' }),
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
  await visit('?noBridge');
  assert.match(await card.innerText(), /当前版本 v0\.1\.2[\s\S]*不支持/);
  assert.equal(await card.locator('button:visible').count(), 0);
  await visit('?slow');
  await emit({ phase: 'available', version: '0.1.3' });
  await page.evaluate(() => mock.resolve());
  await action('download').waitFor();
  await visit('?failGet');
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
  const notes = '<img src=x onerror=alert(1)>\n**纯文本** ' + 'x'.repeat(600);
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
  await action('install').click();
  assert.match(await card.innerText(), /未保存.*请先保存/);
  assert.equal(await installs(), 0);
  await page.evaluate(() => { dock.setDockWorkspace('/mock/a'); dock.openFile('/mock/a/draft.txt'); });
  await page.locator('.ed:visible [data-act=save]').click();
  await page.locator('.wb-tab.dirty').waitFor({ state: 'detached' });
  await page.evaluate(() => dock.setDockWorkspace(null));
  assert.equal(await dirty(), false);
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
    console.log('PASS update-ui: isolated Electron, mock bridge, responsive UI, workspace draft guard');
  } finally {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().forEach(win => win.destroy())).catch(() => {});
    await app.close();
  }
}
