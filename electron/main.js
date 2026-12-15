// The main process: the window, the kernel process, and the app:// scheme through which the page loads its files and
// talks to the kernel. Nothing listens on a port: /api/ requests are passed to the kernel as messages, its answers
// (JSON, files, server-sent event streams) come back as a stream.

import { app, autoUpdater, BrowserWindow, Menu, Notification, dialog, ipcMain, protocol, shell, utilityProcess } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'src', 'web');
const ORIGIN = 'app://claude-pro';
const DEV = !app.isPackaged;

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true } },
]);

// tests and a second copy for trying things: their own data, never the user's
if (process.env.CPD_USER_DATA) app.setPath('userData', path.resolve(process.env.CPD_USER_DATA));
const dataDir = () => path.join(app.getPath('userData'), 'data');
const logDir = () => path.join(app.getPath('userData'), 'logs');

let win = null;
let quitting = false;
let updates;
let browser;

// This entry has no imports from the application or node_modules. A shortcut can become
// usable before NSIS finishes copying the rest of resources/app.
function installerActive() {
  if (DEV || process.platform !== 'win32' || !process.env.LOCALAPPDATA) return false;
  const file = path.join(process.env.LOCALAPPDATA, 'claude-pro-desktop-updater', 'installing.pid');
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 12 || Date.now() - stat.mtimeMs > 15 * 60_000) return false;
    const pid = fs.readFileSync(file, 'ascii').trim();
    if (!/^[1-9]\d{0,9}$/.test(pid)) return false;
    process.kill(Number(pid), 0); // existence check only; never send a signal
    return true;
  } catch (error) {
    return error.code === 'EPERM'; // elevated installer; a stale PID (ESRCH) must not prevent recovery
  }
}

const primary = !installerActive() && app.requestSingleInstanceLock();
if (!primary) app.quit();
app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});

// ---------------------------------------------------------------- the kernel process

let kernel = null;
let kernelReady = null; // resolves once it answers requests
let nextId = 1;
const pending = new Map(); // request id -> {resolve, controller}
const restarts = [];

function startKernel() {
  if (kernel || quitting) return;
  fs.mkdirSync(dataDir(), { recursive: true });
  fs.mkdirSync(logDir(), { recursive: true });
  const env = { ...process.env, CLAUDE_PRO_CONFIG_DIR: dataDir(), CLAUDE_PRO_DESKTOP: '1', FORCE_COLOR: '1' };
  delete env.NO_COLOR;
  delete env.ELECTRON_RUN_AS_NODE;
  // Windows cannot use the virtual app.asar directory as a process working directory.
  const cwd = app.isPackaged ? process.resourcesPath : ROOT;
  const child = utilityProcess.fork(path.join(ROOT, 'electron', 'kernel.cjs'), [], { serviceName: 'Claude Pro Kernel', stdio: 'pipe', env, cwd });
  kernel = child;
  const log = fs.createWriteStream(path.join(logDir(), 'kernel.log'), { flags: 'a' });
  log.write(`\n--- ${new Date().toISOString()} kernel starting\n`);
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  let ready;
  kernelReady = new Promise((resolve) => { ready = resolve; });
  child.on('message', (m) => {
    if (m?.type === 'browser-command' || m?.type === 'browser-disconnect') {
      if (child === kernel && !quitting) void browser?.receive(child, m);
      return;
    }
    if (m?.type === 'ready') return ready();
    if (m?.type === 'fatal') { log.write(`fatal: ${m.message}\n`); return; }
    if (m?.type === 'restart') return; // (it exits now: the exit handler starts the next one)
    const entry = pending.get(m?.id);
    if (!entry) return;
    if (m.type === 'head') {
      const empty = m.status === 204 || m.status === 304;
      const stream = empty ? null : new ReadableStream({
        start: (controller) => { entry.controller = controller; },
        cancel: () => { pending.delete(m.id); kernel?.postMessage({ type: 'abort', id: m.id }); },
      });
      if (empty) pending.delete(m.id);
      entry.resolve(new Response(stream, { status: m.status, headers: m.headers }));
    } else if (m.type === 'chunk') {
      try { entry.controller?.enqueue(new Uint8Array(m.data)); } catch { /* the page went away */ }
    } else if (m.type === 'end') {
      pending.delete(m.id);
      try { entry.controller?.close(); } catch { /* closed */ }
    }
  });
  child.on('exit', (code) => {
    browser?.kernelGone(child);
    log.write(`--- kernel exited (${code})\n`);
    if (kernel === child) kernel = null;
    for (const [id, entry] of pending) {
      pending.delete(id);
      if (entry.controller) { try { entry.controller.close(); } catch { /* closed */ } } else entry.resolve(json(503, { error: '内核正在重启，请稍候' }));
    }
    if (quitting) return;
    // started again, unless it keeps failing at once
    const now = Date.now();
    restarts.push(now);
    while (restarts.length && now - restarts[0] > 60_000) restarts.shift();
    if (restarts.length > 5) {
      dialog.showErrorBox('Claude Pro', `内核进程反复退出，已停止重启。日志：${path.join(logDir(), 'kernel.log')}`);
      return;
    }
    setTimeout(startKernel, code === 0 ? 100 : 1000);
  });
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

async function forward(request, url) {
  if (!kernel) startKernel();
  await kernelReady;
  const id = nextId++;
  const body = request.method === 'GET' || request.method === 'HEAD' ? null : new Uint8Array(await request.arrayBuffer());
  const headers = {};
  request.headers.forEach((value, key) => { headers[key] = value; });
  return new Promise((resolve) => {
    pending.set(id, { resolve, controller: null });
    kernel.postMessage({ type: 'request', id, method: request.method, url: url.pathname + url.search, headers, body });
  });
}

// ---------------------------------------------------------------- the page's files

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8', '.woff2': 'font/woff2',
};
const CSP = "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'";

function serveFile(pathname) {
  const name = pathname === '/' ? 'page.html' : pathname === '/favicon.svg' ? 'logo.svg' : decodeURIComponent(pathname.slice(1));
  const file = path.resolve(WEB, name);
  if (!file.startsWith(WEB + path.sep) || /[\\/](?:routes|\.)/.test(path.relative(WEB, file)) && !name.startsWith('js/') && !name.startsWith('vendor/')) {
    return new Response('not found', { status: 404 });
  }
  const ext = path.extname(file).toLowerCase();
  if (!TYPES[ext]) return new Response('not found', { status: 404 });
  let data;
  try { data = fs.readFileSync(file); } catch { return new Response('not found', { status: 404 }); }
  return new Response(data, { status: 200, headers: { 'content-type': TYPES[ext], 'cache-control': 'no-cache', ...(ext === '.html' ? { 'content-security-policy': CSP } : {}) } });
}

function handleApp(request) {
  const url = new URL(request.url);
  if (url.host !== 'claude-pro') return new Response('not found', { status: 404 });
  if (url.pathname.startsWith('/api/')) return forward(request, url);
  if (request.method !== 'GET') return new Response('method not allowed', { status: 405 });
  return serveFile(url.pathname);
}

// ---------------------------------------------------------------- the window

function createWindow(createEmbeddedBrowser) {
  win = new BrowserWindow({
    width: 1360, height: 880, minWidth: 900, minHeight: 600, show: false,
    title: 'Claude Pro', backgroundColor: '#f6f5f1', autoHideMenuBar: true,
    icon: path.join(WEB, 'icon.ico'),
    webPreferences: { preload: path.join(ROOT, 'electron', 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false },
  });
  win.once('ready-to-show', () => win.show());
  browser = createEmbeddedBrowser(win);
  // Conversation links stay in the same workspace. Other pages (e.g. provider
  // settings) have no browser pane and keep their system-browser behaviour.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !browser.openLink(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (url.startsWith(`${ORIGIN}/`)) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F12' || (input.control && input.shift && input.key.toUpperCase() === 'I')) { win.webContents.toggleDevTools(); event.preventDefault(); }
  });
  // Hash navigation switches workspaces in the same page; only a new document
  // (including a reload), crash or window close loses the ports.
  win.webContents.on('did-navigate', closeTerminals);
  win.webContents.on('render-process-gone', closeTerminals);
  win.on('closed', () => { closeTerminals(); browser = null; win = null; });
  win.loadURL(`${ORIGIN}/`);
}

const terminals = new Set();
function closeTerminals() {
  for (const session of terminals) session.close();
}
ipcMain.on('cpd:project-terminal', async (event, { cwd, cols, rows } = {}) => {
  const [port] = event.ports;
  if (!port) return;
  const session = {
    port, closed: false, ready: false, queue: [],
    close(message) {
      if (this.closed) return;
      this.closed = true;
      terminals.delete(this);
      if (message) port.postMessage(message);
      port.close();
      this.worker?.kill();
    },
  };
  const fail = error => session.close({ type: 'error', error });
  if (quitting || event.sender !== win?.webContents || event.senderFrame !== event.sender.mainFrame ||
      event.senderFrame?.url.split('#')[0] !== `${ORIGIN}/`) {
    return fail('暂时无法打开终端。');
  }
  if (terminals.size >= 12) return fail('最多同时运行 12 个终端，请先结束一个终端。');
  terminals.add(session);
  // Receive at once, so a tab closed while PowerShell is starting stops it. Keystrokes typed
  // meanwhile wait for the PTY (connectTerminal). The page's cwd is checked there; the page
  // itself is no security boundary, so it is not asked again which workspace is shown.
  port.on('message', ({ data }) => {
    if (session.ready) session.worker.postMessage(data);
    else if (session.queue.length < 256) session.queue.push(data);
  });
  port.once('close', () => session.close());
  port.start();
  try {
    const { connectTerminal } = await import('./project-terminal.js');
    await connectTerminal(utilityProcess, session, cwd, cols, rows).catch(error => fail(error.message));
  } catch { fail('无法打开项目终端，请重试。'); }
});

ipcMain.handle('cpd:pick-folder', async (event, { title, defaultPath } = {}) => {
  const owner = BrowserWindow.fromWebContents(event.sender);
  const r = await dialog.showOpenDialog(owner, { title: title || '选择项目文件夹', ...(defaultPath && path.isAbsolute(defaultPath) ? { defaultPath } : {}), properties: ['openDirectory', 'createDirectory'] });
  return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
});
ipcMain.on('cpd:notify', (event, { title, body } = {}) => {
  if (!Notification.isSupported() || win?.isFocused()) return;
  const n = new Notification({ title: title || 'Claude Pro', body: body || '' });
  n.on('click', () => { win?.show(); win?.focus(); });
  n.show();
});
ipcMain.handle('cpd:reveal', (event, p) => { if (p && path.isAbsolute(p)) shell.showItemInFolder(p); });
ipcMain.handle('cpd:open-external', (event, url) => { if (/^https?:\/\//i.test(url)) return shell.openExternal(url); });
ipcMain.handle('cpd:app-info', () => ({ version: app.getVersion(), dataDir: dataDir(), logDir: logDir(), electron: process.versions.electron }));

async function setupUpdates() {
  try {
    const { wireUpdates } = await import('./updates.js');
    return wireUpdates({ getWindow: () => win, getKernel: () => quitting ? null : kernel });
  } catch (error) {
    // Never run an unverified update or disable signature checks to recover from a damaged install.
    const state = {
      current: app.getVersion(), phase: 'disabled', version: null, notes: '', progress: 0, transferred: 0,
      total: 0, lastChecked: 0, autoCheck: false, autoDownload: false, needsRepair: true,
      message: '更新组件未能加载。请等安装完成后重新打开；若仍提示，请用官网完整安装包覆盖安装，不必卸载。',
    };
    ipcMain.handle('cpd:update', () => state);
    try {
      fs.mkdirSync(logDir(), { recursive: true });
      const code = /^[A-Z_]{2,60}$/.test(error?.code) ? error.code : 'UNAVAILABLE';
      fs.appendFileSync(path.join(logDir(), 'kernel.log'), `\n${new Date().toISOString()} updater unavailable: ${code}\n`);
    } catch { /* logging must not prevent startup */ }
    return null;
  }
}

app.whenReady().then(async () => {
  if (!primary || quitting) return;
  Menu.setApplicationMenu(null);
  protocol.handle('app', handleApp);
  updates = await setupUpdates();
  const { createEmbeddedBrowser } = await import('./embedded-browser.js');
  if (quitting) { updates?.stop(); return; }
  startKernel();
  createWindow(createEmbeddedBrowser);
});

// electron-updater emits this on Electron's autoUpdater right before it quits the app for the installer. The window
// goes at once and the installer shows nothing: say that it comes back by itself.
let updateQuit = false;
autoUpdater.on('before-quit-for-update', () => {
  updateQuit = true;
  try {
    if (Notification.isSupported()) new Notification({ title: 'Claude Pro 正在更新', body: '安装完成后会自动重新打开，通常只需几秒。', silent: true }).show();
  } catch { /* no notification: the update goes on */ }
});

app.on('window-all-closed', () => app.quit());
// The app quits once the kernel has written what is still buffered and, for an update, ended the browser broker: it
// runs as this program, detached, and the installer waits for every process of it to end. At most 3 s; the window
// goes at once.
let kernelStopping = false;
app.on('before-quit', (event) => {
  quitting = true;
  closeTerminals();
  updates?.stop();
  const k = kernel;
  if (!k || kernelStopping) return;
  kernelStopping = true;
  event.preventDefault();
  win?.hide();
  let timer = null;
  const finish = () => { clearTimeout(timer); k.off('exit', finish); app.quit(); };
  timer = setTimeout(() => { try { k.kill(); } catch { /* gone */ } finish(); }, 3000);
  k.once('exit', finish);
  try { k.postMessage({ type: 'shutdown', update: updateQuit }); } catch { finish(); }
});
