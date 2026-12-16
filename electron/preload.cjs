// What the page may ask of the desktop beyond the console's API (window.cpd). Kept small: the page itself has no
// Node.js and no access to Electron.
const { contextBridge, ipcRenderer } = require('electron');

// Only a real click/keyboard activation of an install button can spend this one-shot gesture.
// Keep this in the isolated preload, not in page state accessible to scripts.
let installClick = false;
window.addEventListener('click', event => {
  const button = event.target?.closest?.('#restartUpdate, #updateCard [data-update="install"], #updatePopover [data-update="install"]');
  installClick = Boolean(event.isTrusted && button && !button.disabled && !button.hidden);
  if (installClick) setTimeout(() => { installClick = false; }, 0);
}, true);

// A real workbench action creates a single private channel. No global write-by-id
// API: only the pane which opened this terminal can send keystrokes to it.
let terminalGesture = false;
let liveTerminals = 0;
function allowTerminal(event) {
  if (!event.isTrusted) return;
  terminalGesture = true;
  setTimeout(() => { terminalGesture = false; }, 0);
}
window.addEventListener('click', event => {
  if (event.target.closest?.('#main [data-show-terminal], #dock [data-h="terminal"], #dock [data-p="new"], #dock [data-p="restart"]')) allowTerminal(event);
}, true);
window.addEventListener('keydown', event => {
  if (!event.repeat && event.ctrlKey && !event.altKey && event.code === 'Backquote') allowTerminal(event);
  // Ctrl+R is history search in the shell. Elsewhere it reloads the page, which ends every
  // terminal: ask first, as a stray key must not stop a dev server or a build.
  if (event.isTrusted && (event.key === 'F5' || (event.ctrlKey && !event.shiftKey && event.key.toLowerCase() === 'r')) &&
      !event.target.closest?.('#dock .term-host, #dock .browser-panel')) {
    event.preventDefault();
    if (!event.repeat && confirmReload()) location.reload();
  }
}, true);

function confirmReload() {
  return !liveTerminals || confirm(`刷新页面会结束正在运行的 ${liveTerminals} 个终端及其中的程序。确定刷新？`);
}

function openProjectTerminal(cwd, cols, rows, notify) {
  if (!terminalGesture || typeof notify !== 'function' || typeof cwd !== 'string') return null;
  terminalGesture = false;
  const { port1, port2 } = new MessageChannel();
  let live = true;
  liveTerminals++;
  const end = () => {
    if (live) liveTerminals--;
    live = false;
    port1.close();
  };
  port1.onmessage = ({ data }) => {
    notify(data);
    if (data.type !== 'data') end();
  };
  ipcRenderer.postMessage('cpd:project-terminal', { cwd, cols, rows }, [port2]);
  return {
    write(data) {
      if (typeof data !== 'string') return;
      for (let i = 0; i < data.length;) {
        let end = Math.min(i + 65536, data.length);
        if (end < data.length && /[\uD800-\uDBFF]/.test(data[end - 1])) end--;
        port1.postMessage({ type: 'input', data: data.slice(i, end) });
        i = end;
      }
    },
    ack: length => port1.postMessage({ type: 'ack', length }),
    resize: (cols, rows) => port1.postMessage({ type: 'resize', cols, rows }),
    close: end,
  };
}

// Keyboard events in the native guest never reach the host's fullscreen element.
ipcRenderer.on('cpd:browser-escape', () => {
  if (document.fullscreenElement?.matches('.browser-panel')) document.exitFullscreen().catch(() => {});
});

contextBridge.exposeInMainWorld('cpd', {
  desktop: true,
  platform: process.platform,
  // a folder chosen in the system's dialog: its path, or null
  pickFolder: (title, defaultPath) => ipcRenderer.invoke('cpd:pick-folder', { title: typeof title === 'string' ? title : '', defaultPath: typeof defaultPath === 'string' ? defaultPath : '' }),
  // a notification of the system (a task done while the window is not in front)
  notify: (title, body) => ipcRenderer.send('cpd:notify', { title: String(title || ''), body: String(body || '') }),
  // show a file or folder in the file manager
  reveal: (path) => ipcRenderer.invoke('cpd:reveal', String(path || '')),
  openProjectTerminal,
  // before a reload the page asks for itself (it ends every terminal)
  confirmReload,
  openExternal: (url) => ipcRenderer.invoke('cpd:open-external', String(url || '')),
  appInfo: () => ipcRenderer.invoke('cpd:app-info'),
  browser: {
    action: (scope, name, value) => ipcRenderer.invoke('cpd:browser', scope, name, value),
    layout: (scope, id, bounds) => ipcRenderer.send('cpd:browser-layout', scope, id, bounds),
    subscribe: (notify) => {
      if (typeof notify !== 'function') throw new TypeError('Expected listener');
      const receive = (_, state) => notify(state);
      ipcRenderer.on('cpd:browser-state', receive);
      return () => ipcRenderer.removeListener('cpd:browser-state', receive);
    },
  },
  updates: {
    get: () => ipcRenderer.invoke('cpd:update', 'get'),
    configure: (options) => ipcRenderer.invoke('cpd:update', 'configure', options),
    check: () => ipcRenderer.invoke('cpd:update', 'check'),
    download: () => ipcRenderer.invoke('cpd:update', 'download'),
    install: () => {
      if (!installClick) return ipcRenderer.invoke('cpd:update', 'get');
      installClick = false;
      return ipcRenderer.invoke('cpd:update', 'install');
    },
    subscribe: (notify) => {
      if (typeof notify !== 'function') throw new TypeError('Expected listener');
      const receive = (_, state) => notify(state);
      ipcRenderer.on('cpd:update-state', receive);
      return () => ipcRenderer.removeListener('cpd:update-state', receive);
    },
  },
});
