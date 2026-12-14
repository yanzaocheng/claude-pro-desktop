import { app, dialog, ipcMain, net } from 'electron';
import updaterLib from 'electron-updater';
import path from 'node:path';
import { makeUpdater } from './update-feed.js';
import { UpdateManager } from './update-manager.js';

let serial = 0;
const denied = message => ({ ok: false, message });
const retry = '暂时不能确认内核状态，请稍后重试。';

async function lockForUpdate(getWindow, getKernel) {
  const window = getWindow(), kernel = getKernel();
  if (!kernel || !window || window.isDestroyed()) return denied(retry);
  const id = ++serial;
  // Shorter than the kernel's 30 s lease, including the time spent waiting for its acknowledgement.
  const start = performance.now();
  const valid = () => performance.now() - start < 25000 && kernel === getKernel() && window === getWindow() && !window.isDestroyed();
  const release = () => {
    try { kernel.postMessage({ type: 'update-unlock', id }); } catch { /* already gone */ }
    if (!window.isDestroyed()) window.setEnabled(true);
  };
  window.setEnabled(false);
  const result = await new Promise(resolve => {
    function finish(value) {
      clearTimeout(timer);
      kernel.off('message', receive);
      kernel.off('exit', exit);
      resolve(value);
    }
    const exit = () => finish(denied(retry));
    const timer = setTimeout(exit, 7000);
    function receive(message) {
      if (message?.type === 'update-lock-result' && message.id === id) finish(message);
    }
    kernel.on('message', receive);
    kernel.once('exit', exit);
    try { kernel.postMessage({ type: 'update-lock', id }); } catch { exit(); }
  });
  if (result.ok && valid()) {
    try {
      const clean = await Promise.race([
        window.webContents.executeJavaScript('import("/js/dock.js").then(d => !d.hasUnsavedEditors())'),
        new Promise(resolve => setTimeout(resolve, 3000, false).unref()),
      ]);
      if (clean && valid()) return { ok: true, release, valid };
    } catch { /* a navigating or unresponsive page is not safe to stop */ }
    release();
    return denied('请先保存工作区中的文件，等待页面就绪后重试。');
  }
  release();
  return denied(result.message || retry);
}

export function wireUpdates({ getWindow, getKernel }) {
  const disabled = !app.isPackaged ? '开发模式不执行安装包更新。请使用 Windows 安装版。'
    : process.platform !== 'win32' || process.arch !== 'x64' ? '当前仅支持 Windows x64 安装版更新。' : '';
  const manager = new UpdateManager({
    version: app.getVersion(), disabled,
    updater: disabled ? null : makeUpdater(updaterLib, net.fetch.bind(net)),
    preferences: path.join(app.getPath('userData'), 'updates.json'),
    publish(state) {
      const window = getWindow();
      if (window && !window.isDestroyed()) window.webContents.send('cpd:update-state', state);
    },
    async confirm(version) {
      const window = getWindow();
      if (!window) return false;
      const { response } = await dialog.showMessageBox(window, {
        type: 'question', title: 'Claude Pro 更新', message: `重启并安装 ${version}？`,
        detail: '请先保存文件及草稿。若仍有任务在运行，客户端会留在当前版本。',
        buttons: ['稍后', '重启更新'], defaultId: 0, cancelId: 0, noLink: true,
      });
      return response === 1;
    },
    lock: () => lockForUpdate(getWindow, getKernel),
  });
  ipcMain.handle('cpd:update', (event, action, patch) => {
    if (event.sender !== getWindow()?.webContents || event.senderFrame !== event.sender.mainFrame ||
        !event.senderFrame?.url.startsWith('app://claude-pro/')) throw new Error('无效的更新请求来源。');
    switch (action) {
      case 'get': return manager.state;
      case 'configure': return manager.configure(patch);
      case 'check': return manager.check();
      case 'download': return manager.download();
      case 'install': return manager.install();
      default: throw new Error('未知的更新操作。');
    }
  });
  // User-data overrides are for isolated tests; they must never poll a production feed on their own.
  if (!process.env.CPD_USER_DATA) manager.start();
  return manager;
}
