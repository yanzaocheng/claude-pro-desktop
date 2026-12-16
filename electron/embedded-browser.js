// One Chromium profile for the app's web pages, separate from the privileged app:// page.
// Tabs belong to conversations. Only the kernel can drive them, over its private IPC channel;
// neither the UI nor the guests get a debugging endpoint or arbitrary DevTools commands.
import { ipcMain, session, WebContentsView } from 'electron';
import { randomBytes } from 'node:crypto';

const blank = 'about:blank';
const allowed = url => {
  if (url === blank) return true;
  if (typeof url !== 'string' || url.length > 32768) return false;
  try {
    const u = new URL(url);
    return ['https:', 'http:'].includes(u.protocol) && !u.username && !u.password;
  } catch { return false; }
};
const invalidUrl = '只支持 HTTP 或 HTTPS 网页。';
const validScope = name => typeof name === 'string' && /^(?:new|s):[^\0\n\r]{1,2048}$/.test(name);
const id = () => randomBytes(16).toString('hex');
const commands = new Set([
  'Page.enable', 'Page.getFrameTree', 'Page.setWebLifecycleState', 'Page.navigate', 'Page.reload',
  'Page.getNavigationHistory', 'Page.navigateToHistoryEntry', 'Page.getLayoutMetrics', 'Page.captureScreenshot', 'Page.handleJavaScriptDialog',
  'Network.enable', 'Emulation.setFocusEmulationEnabled', 'Accessibility.getFullAXTree',
  'DOM.getFrameOwner', 'DOM.resolveNode', 'DOM.scrollIntoViewIfNeeded', 'DOM.getContentQuads', 'DOM.getNodeForLocation', 'DOM.setFileInputFiles',
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Runtime.evaluate', 'Runtime.callFunctionOn',
  'Runtime.awaitPromise', 'Runtime.releaseObject', 'Runtime.releaseObjectGroup',
]);
const events = new Set([
  'Page.frameStartedLoading', 'Page.frameStoppedLoading', 'Page.loadEventFired', 'Page.frameNavigated',
  'Page.navigatedWithinDocument', 'Page.javascriptDialogOpening', 'Page.javascriptDialogClosed',
  'Network.requestWillBeSent', 'Network.loadingFinished', 'Network.loadingFailed',
]);

function profile() {
  const ses = session.fromPartition('persist:cpd-browser');
  ses.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.webRequest.onBeforeRequest((details, callback) => {
    const ok = details.resourceType === 'mainFrame' ? allowed(details.url)
      : /^(?:https?|wss?|data|blob|about):/i.test(details.url);
    callback({ cancel: !ok });
  });
  return ses;
}

export function createEmbeddedBrowser(win) {
  const groups = new Map();
  const connections = new Map();
  let watched = '', shown = null, count = 0, partition;
  const trusted = event => !win.isDestroyed() && event.sender === win.webContents &&
    event.senderFrame === event.sender.mainFrame && event.senderFrame?.url.split('#')[0] === 'app://claude-pro/';
  const get = scope => {
    if (!validScope(scope)) throw new Error('请先打开一个会话。');
    if (!groups.has(scope)) groups.set(scope, { scope, tabs: new Map(), active: null, reveal: false });
    return groups.get(scope);
  };
  const target = tab => ({ type: 'page', targetId: tab.id, title: tab.title, url: tab.url, openerId: tab.opener });
  function emit(group, method, params, sessionId) {
    for (const connection of connections.values()) {
      if (connection.group === group && (!sessionId || connection.attached.has(sessionId))) {
        connection.send({ method, params, sessionId });
      }
    }
  }
  function hide() {
    if (!shown) return;
    if (!win.isDestroyed()) win.contentView.removeChildView(shown.view);
    shown = null;
  }
  function update(group, reveal = false, focusAddress = false) {
    if (reveal) group.reveal = true;
    if (watched !== group.scope || win.isDestroyed() || win.webContents.isDestroyed()) return;
    const tab = group.active;
    if (shown && (shown !== tab || tab.error)) hide();
    const history = tab?.wc.navigationHistory;
    win.webContents.send('cpd:browser-state', {
      scope: watched, active: tab?.id ?? null, reveal: group.reveal, focusAddress,
      tabs: [...group.tabs.values()].map(({ id, title, url, loading, error }) => ({ id, title, url, loading, error })),
      canBack: history?.canGoBack() ?? false, canForward: history?.canGoForward() ?? false,
    });
    group.reveal = false;
  }
  function select(tab, reveal = false) {
    tab.group.active = tab;
    update(tab.group, reveal);
  }
  function remove(tab) {
    const group = tab.group;
    const order = [...group.tabs.values()];
    if (!group.tabs.delete(tab.id)) return;
    count--;
    if (shown === tab) hide();
    if (group.active === tab) group.active = order[order.indexOf(tab) + 1] || [...group.tabs.values()].at(-1) || null;
    for (const c of connections.values()) c.attached.delete(tab.id);
    emit(group, 'Target.targetDestroyed', { targetId: tab.id });
    if (!tab.wc.isDestroyed()) tab.wc.close({ waitForBeforeUnload: false });
    update(group);
  }
  function navigate(tab, url) {
    if (!allowed(url)) throw new Error(invalidUrl);
    tab.url = url;
    tab.error = '';
    tab.wc.loadURL(url).catch(() => {}); // did-fail-load reports errors, except cancelled navigations
  }
  function open(group, url = blank, opener = undefined) {
    if (!allowed(url)) throw new Error(invalidUrl);
    if (count >= 32 || group.tabs.size >= 12) throw new Error('打开的标签页过多，请先关闭不用的网页。');
    if (!partition) partition = profile();
    const view = new WebContentsView({ webPreferences: {
      session: partition, sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, webviewTag: false, safeDialogs: true, navigateOnDragDrop: false,
    } });
    // A background conversation still needs a useful viewport before the panel is first shown.
    view.setBounds({ x: 0, y: 0, width: 900, height: 720 });
    const wc = view.webContents;
    const tab = { id: id(), opener, view, wc, group, url, title: '', loading: false, error: '' };
    group.tabs.set(tab.id, tab);
    count++;
    const refresh = () => {
      if (wc.isDestroyed() || !tab.group.tabs.has(tab.id)) return;
      tab.loading = wc.isLoadingMainFrame();
      const address = wc.getURL();
      if (!tab.error && address && allowed(address)) tab.url = address;
      tab.title = wc.getTitle().slice(0, 512);
      emit(tab.group, 'Target.targetInfoChanged', { targetInfo: target(tab) });
      update(tab.group);
    };
    wc.on('will-frame-navigate', e => { if (e.isMainFrame && !allowed(e.url)) e.preventDefault(); });
    wc.on('will-redirect', e => { if (e.isMainFrame && !allowed(e.url)) e.preventDefault(); });
    wc.setWindowOpenHandler(({ url }) => {
      if (allowed(url)) {
        try { open(tab.group, url, tab.id); } catch { /* deny popups past the tab limit */ }
      }
      return { action: 'deny' };
    });
    // Native pages don't bubble their shortcuts to the address bar in the host renderer.
    wc.on('before-input-event', (event, input) => {
      if (shown !== tab || input.type !== 'keyDown' || input.shift || input.alt) return;
      const key = input.key.toLowerCase();
      if (key === 'escape' && !input.control && win.isFullScreen()) {
        event.preventDefault();
        win.webContents.send('cpd:browser-escape');
        return;
      }
      if (key !== 'f5' && !(input.control && ['r', 'l', 't', 'w'].includes(key))) return;
      event.preventDefault();
      if (input.isAutoRepeat) return;
      if (key === 'r' || key === 'f5') return wc.reload();
      if (key === 'w') return remove(tab);
      if (key === 't') {
        try { open(tab.group); } catch { return; }
      }
      win.webContents.focus();
      update(tab.group, false, true);
    });
    wc.on('did-start-navigation', e => { if (e.isMainFrame) tab.error = ''; });
    for (const event of ['did-start-loading', 'did-stop-loading', 'did-navigate', 'did-navigate-in-page', 'page-title-updated']) wc.on(event, refresh);
    wc.on('did-fail-load', (_event, code, reason, address, main) => {
      if (!main || code === -3) return;
      tab.error = `网页无法打开：${reason}`;
      if (allowed(address)) tab.url = address;
      refresh();
    });
    wc.on('render-process-gone', () => { tab.error = '网页进程已退出，请重新加载。'; refresh(); });
    wc.once('destroyed', () => remove(tab));
    wc.debugger.on('detach', () => {
      for (const c of connections.values()) {
        if (c.attached.delete(tab.id)) c.send({ method: 'Target.detachedFromTarget', params: { sessionId: tab.id } });
      }
    });
    wc.debugger.on('message', (_event, method, params) => {
      if (!events.has(method)) return;
      // BrowserSession tracks network quietness; it doesn't need request headers or bodies.
      if (method.startsWith('Network.')) params = { requestId: params.requestId };
      emit(tab.group, method, params, tab.id);
    });
    emit(group, 'Target.targetCreated', { targetInfo: target(tab) });
    select(tab, true);
    navigate(tab, url);
    return tab;
  }
  function find(group, key) {
    const tab = group.tabs.get(key);
    if (!tab || tab.wc.isDestroyed()) throw new Error('标签页已关闭或不属于当前会话。');
    return tab;
  }
  function watch(scope) {
    if (watched !== scope) hide();
    watched = scope;
    if (scope) update(get(scope));
  }
  function action(scope, name, value) {
    if (name === 'watch' && (scope === '' || validScope(scope))) return watch(scope);
    if (name === 'adopt' && validScope(scope) && scope.startsWith('s:') && validScope(value) && value.startsWith('new:')) {
      const from = groups.get(value);
      if (!from) return;
      const to = get(scope);
      for (const tab of from.tabs.values()) {
        tab.group = to;
        to.tabs.set(tab.id, tab);
        emit(to, 'Target.targetCreated', { targetInfo: target(tab) });
      }
      to.active ||= from.active;
      groups.delete(value);
      if (watched === value) watch(scope);
      else update(to);
      return;
    }
    if (!scope || scope !== watched) throw new Error('请先切换到对应的会话。');
    const group = get(scope), tab = group.active;
    if (name === 'new') { open(group, value || blank); return; }
    if (name === 'select') return select(find(group, value));
    if (name === 'close') return remove(find(group, value));
    if (name === 'navigate') {
      if (tab) navigate(tab, value); else open(group, value);
      return;
    }
    if (!tab) return;
    const wc = tab.wc, history = wc.navigationHistory;
    if (name === 'back' && history.canGoBack()) history.goBack();
    if (name === 'forward' && history.canGoForward()) history.goForward();
    if (name === 'reload') { if (tab.error) navigate(tab, tab.url); else wc.reload(); }
    if (name === 'stop') wc.stop();
    if (name === 'focus' && shown === tab) wc.focus();
  }
  ipcMain.handle('cpd:browser', (event, scope, name, value) => {
    if (!trusted(event)) return { error: '不允许访问浏览器。' };
    try { action(scope, name, value); return { ok: true }; }
    catch (error) { return { error: error.message }; }
  });
  ipcMain.on('cpd:browser-layout', (event, scope, key, rect) => {
    if (!trusted(event) || watched !== scope) return;
    if (!rect) return hide();
    const tab = groups.get(scope)?.active;
    if (!tab || key !== tab.id || tab.error || tab.wc.isDestroyed()) return;
    const [w, h] = win.getContentSize(), z = win.webContents.getZoomFactor();
    if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return hide();
    const x = Math.max(0, Math.round(rect.x * z)), y = Math.max(0, Math.round(rect.y * z));
    const width = Math.min(w - x, Math.round(rect.width * z)), height = Math.min(h - y, Math.round(rect.height * z));
    if (width < 2 || height < 2) return hide();
    tab.view.setBounds({ x, y, width, height });
    if (shown !== tab) {
      hide();
      win.contentView.addChildView(tab.view);
      shown = tab;
    }
  });

  // Emulate only the browser-level Target methods used by BrowserSession. Page commands
  // are sent directly to the selected guest's debugger, never to the host webContents.
  function detach(connection, key) {
    if (!connection.attached.delete(key)) return;
    const tab = connection.group.tabs.get(key);
    if (tab && !tab.wc.isDestroyed() && tab.wc.debugger.isAttached() && ![...connections.values()].some(c => c.attached.has(key))) {
      tab.wc.debugger.detach();
    }
  }
  function disconnect(channel) {
    const c = connections.get(channel);
    if (!c) return;
    connections.delete(channel);
    for (const key of c.attached) detach(c, key);
  }
  async function command(c, { method, params = {}, sessionId }) {
    const { group } = c;
    switch (method) {
      case 'Target.setDiscoverTargets': return {};
      case 'Target.getTargets': return { targetInfos: [...group.tabs.values()].map(target), activeTargetId: group.active?.id };
      case 'Target.createTarget': return { targetId: open(group, params.url).id };
      case 'Target.attachToTarget': {
        const tab = find(group, params.targetId);
        if (!tab.wc.debugger.isAttached()) tab.wc.debugger.attach('1.3');
        c.attached.add(tab.id);
        return { sessionId: tab.id };
      }
      case 'Target.detachFromTarget': detach(c, params.sessionId); return {};
      case 'Target.activateTarget': select(find(group, params.targetId), true); return {};
      case 'Target.closeTarget': remove(find(group, params.targetId)); return { success: true };
    }
    if (!commands.has(method) || !c.attached.has(sessionId)) throw new Error('未连接到此网页或不允许该操作。');
    const tab = find(group, sessionId);
    if (method === 'Page.navigate' && !allowed(params.url)) throw new Error(invalidUrl);
    if (['Page.navigate', 'Page.navigateToHistoryEntry', 'Page.reload'].includes(method)) select(tab, true);
    return tab.wc.debugger.sendCommand(method, params);
  }
  async function receive(child, { type, channel, scope, message }) {
    if (type === 'browser-disconnect') return disconnect(channel);
    if (!message || !Number.isSafeInteger(message.id)) return;
    const send = response => {
      try { child.postMessage({ type: 'browser-response', channel, message: response }); } catch { /* kernel exited */ }
    };
    try {
      let c = connections.get(channel);
      if (!c && message.method === 'Target.setDiscoverTargets' && validScope(scope) && scope.startsWith('s:')) {
        c = { child, send, group: get(scope), attached: new Set() };
        connections.set(channel, c);
      }
      if (!c || c.child !== child || c.group.scope !== scope) throw new Error('浏览器会话已断开。');
      send({ id: message.id, result: await command(c, message) });
    } catch (error) { send({ id: message.id, error: { message: error.message } }); }
  }
  win.webContents.on('did-navigate', () => watch(''));
  win.webContents.on('render-process-gone', () => watch(''));
  win.once('closed', () => {
    watched = '';
    ipcMain.removeHandler('cpd:browser');
    ipcMain.removeAllListeners('cpd:browser-layout');
    for (const [channel, c] of connections) {
      try { c.child.postMessage({ type: 'browser-closed', channel }); } catch { /* kernel exited */ }
      disconnect(channel);
    }
    for (const group of groups.values()) for (const tab of group.tabs.values()) remove(tab);
    groups.clear();
  });
  return {
    receive,
    kernelGone(child) { for (const [channel, c] of connections) if (c.child === child) disconnect(channel); },
    openLink(url) {
      if (!watched || !allowed(url)) return false;
      try { open(get(watched), url); } catch { update(get(watched), true); }
      return true;
    },
  };
}
