// What the page may ask of the desktop beyond the console's API (window.cpd). Kept small: the page itself has no
// Node.js and no access to Electron.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cpd', {
  desktop: true,
  platform: process.platform,
  // a folder chosen in the system's dialog: its path, or null
  pickFolder: (title, defaultPath) => ipcRenderer.invoke('cpd:pick-folder', { title: typeof title === 'string' ? title : '', defaultPath: typeof defaultPath === 'string' ? defaultPath : '' }),
  // a notification of the system (a task done while the window is not in front)
  notify: (title, body) => ipcRenderer.send('cpd:notify', { title: String(title || ''), body: String(body || '') }),
  // show a file or folder in the file manager
  reveal: (path) => ipcRenderer.invoke('cpd:reveal', String(path || '')),
  openExternal: (url) => ipcRenderer.invoke('cpd:open-external', String(url || '')),
  appInfo: () => ipcRenderer.invoke('cpd:app-info'),
  updates: {
    get: () => ipcRenderer.invoke('cpd:update', 'get'),
    configure: (options) => ipcRenderer.invoke('cpd:update', 'configure', options),
    check: () => ipcRenderer.invoke('cpd:update', 'check'),
    download: () => ipcRenderer.invoke('cpd:update', 'download'),
    install: () => ipcRenderer.invoke('cpd:update', 'install'),
    subscribe: (notify) => {
      if (typeof notify !== 'function') throw new TypeError('Expected listener');
      const receive = (_, state) => notify(state);
      ipcRenderer.on('cpd:update-state', receive);
      return () => ipcRenderer.removeListener('cpd:update-state', receive);
    },
  },
});
