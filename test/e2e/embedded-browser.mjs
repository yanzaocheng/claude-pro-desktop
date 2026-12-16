// The real desktop Browser tool and the dock drive the same WebContentsView. Only the site and model are fake.
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { startFakeModel } from './fake-model.mjs';

if (process.platform !== 'win32') process.exit(0);
const root = path.resolve(import.meta.dirname, '../..');
const out = path.join(root, '.test-data');
fs.mkdirSync(out, { recursive: true });
const run = fs.mkdtempSync(path.join(out, 'browser-'));
const user = path.join(run, 'user'), project = path.join(run, 'project');
// Allowlist, not ...process.env: no CLAUDE_PRO_BROWSER, credentials, proxies or PowerShell browser discovery.
const env = {
  SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot, PATH: path.join(process.env.SystemRoot, 'System32'),
  CPD_USER_DATA: user, CLAUDE_PRO_CONFIG_DIR: path.join(user, 'data'), CLAUDE_PRO_IMPORT_FROM: path.join(run, 'empty'),
  HOME: user, USERPROFILE: user, TEMP: run, TMP: run, GIT_CEILING_DIRECTORIES: run,
  APPDATA: path.join(user, 'AppData/Roaming'), LOCALAPPDATA: path.join(user, 'AppData/Local'),
};
for (const dir of [env.CLAUDE_PRO_CONFIG_DIR, env.CLAUDE_PRO_IMPORT_FROM, env.APPDATA, env.LOCALAPPDATA, project]) {
  fs.mkdirSync(dir, { recursive: true });
}
const file = path.join(run, 'blocked.html');
fs.writeFileSync(file, '<title>Forbidden</title>file-canary');

const pages = new Map([['/start', 'Start'], ['/manual', 'Manual'], ['/spare', 'Spare'], ['/other', 'Other']]);
let visit = 0;
const site = http.createServer((req, res) => {
  const name = pages.get(req.url);
  if (!name) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(`<!doctype html><title>${name} ${++visit}</title><h1>${name}-body</h1>
    <input aria-label="Note"><button onclick="if(event.isTrusted) this.textContent='Stamped '+document.querySelector('input').value">Stamp</button>`);
});
let turn, seq = 0, model, client;
try {
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${site.address().port}`;
  model = await startFakeModel({ cwd: project, browser({ prompt, result, tools }) {
    if (!turn || (!result && !prompt.includes(turn.prompt))) return 'Unexpected request';
    if (!result && tools.some(t => t.name === 'Browser')) return turn.input;
    turn.result = result;
    return turn.done;
  } });
  fs.writeFileSync(path.join(env.CLAUDE_PRO_CONFIG_DIR, 'providers.json'), JSON.stringify({
    fake: { custom: true, protocol: 'anthropic', baseUrl: `http://127.0.0.1:${model.port}`, apiKey: 'local-only', model: 'fake-model', models: [{ id: 'fake-model', window: 200000 }] },
  }));
  fs.writeFileSync(path.join(env.CLAUDE_PRO_CONFIG_DIR, 'settings.json'), JSON.stringify({ model: 'fake/fake-model' }));

  const exe = process.env.CPD_EXE;
  const args = ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'];
  client = await electron.launch(exe ? { executablePath: exe, args, env } : { cwd: root, args: [...args, root], env });
  const page = await client.firstWindow();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const panel = page.locator('.browser-panel:visible');
  const address = panel.locator('.browser-address');
  const tabs = panel.locator('.browser-tab');
  const selected = panel.locator('.browser-tab[aria-selected=true]:not(.loading)');
  const show = page.locator('.chat-head [data-show-browser]');
  const toggle = page.locator('[data-h=browser]');
  const control = key => panel.locator(`[data-browser=${key}]`).click();
  const external = panel.locator('[data-browser=external]');
  const fullscreen = panel.locator('[data-browser=fullscreen]');
  async function live(id) {
    if (!id) id = await page.evaluate(async cwd => {
      const res = await fetch('/api/live/new', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd }) });
      if (!res.ok) throw new Error(`new: ${res.status} ${await res.text()}`);
      return (await res.json()).peerId;
    }, project);
    assert.ok(id, 'missing peerId');
    const old = await page.$('#lsub');
    await page.evaluate(id => { location.hash = `#/live/${id}`; }, id);
    await old?.waitForElementState('hidden');
    // #lsub's path is painted by setStatus, not by the initial connecting view.
    await page.locator('#lsub [data-copy-path]').waitFor({ state: 'attached' });
    await page.locator('.chat-head [data-show-browser]:enabled:visible, [data-h=browser]:enabled:visible').first().waitFor();
    return id;
  }
  async function browser(input, denied = false, selector = '#lcomp textarea') {
    turn = { input, prompt: `Browser probe ${++seq}.`, done: `Browser finished ${seq}.` };
    const box = page.locator(selector);
    await box.fill(turn.prompt);
    await box.press('Enter');
    await page.locator('#log .it-text').filter({ hasText: turn.done }).waitFor({ timeout: 30000 });
    await page.locator('#lcomp [data-stop]').waitFor({ state: 'hidden' });
    const { result } = turn;
    assert.ok(result, 'Browser not offered to the model');
    const text = typeof result.content === 'string' ? result.content : result.content.map(b => b.text).join('\n');
    assert.equal(Boolean(result.is_error), denied, `${JSON.stringify(input)}: ${text}`);
    return text;
  }

  // BrowserView and other target types need not be Playwright windows. Match by URL, then track native ids.
  async function until(label, check) {
    let views;
    for (let i = 0; i < 150; i++) {
      views = await client.evaluate(({ BrowserWindow, webContents }) => {
        const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('app://claude-pro/'));
        return webContents.getAllWebContents().filter(w => w !== win.webContents).map(w => {
          const view = win.contentView.children.find(v => v.webContents === w);
          const bounds = view?.getBounds();
          return { id: w.id, url: w.getURL(), title: w.getTitle(), loading: w.isLoadingMainFrame(), bounds,
            visible: !!(view?.getVisible() && bounds.width && bounds.height), windowWidth: win.getContentBounds().width };
        });
      });
      const match = check(views);
      if (match) return match;
      await wait(100);
    }
    assert.fail(`${label}: ${JSON.stringify(views)}`);
  }
  async function shown(url, id, oldTitle) {
    const view = await until(`show ${url}`, vs => vs.find(v => v.visible && !v.loading && v.url === url && v.title !== oldTitle && / \d+$/.test(v.title)));
    if (id) assert.equal(view.id, id, `reused ${url}`);
    await selected.filter({ hasText: view.title }).waitFor();
    assert.equal(await address.inputValue(), url);
    return view;
  }
  async function hide(button, id) {
    await button.click();
    await panel.waitFor({ state: 'hidden' });
    await until('detached or hidden, not destroyed', vs => vs.find(v => v.id === id && !v.visible));
  }
  const gone = id => until(`destroy ${id}`, vs => !vs.some(v => v.id === id));
  async function enter(url) { await address.fill(url); await address.press('Enter'); }

  await page.locator('#ncomp textarea').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await client.evaluate(({ app }) => app.getPath('userData')), user);
  const a = await live();
  assert.ok(!await panel.isVisible());
  await browser({ action: 'open', url: `${base}/start` }); // no browser override and no manual reveal
  const first = await shown(`${base}/start`);
  const { x, width, height } = first.bounds;
  assert.ok(width > 100 && height > 100 && x + width / 2 > first.windowWidth / 2 && x + width <= first.windowWidth + 2);
  // Intercept the OS handoff in this isolated instance. Never launch the user's browser.
  await client.evaluate(({ shell }) => {
    globalThis.openedUrls = [];
    const record = async url => { globalThis.openedUrls.push(url); };
    shell.openExternal = record;
    if (shell.openExternal !== record) throw new Error('Could not intercept shell.openExternal');
  });
  await address.fill(`${base}/not-submitted`);
  await external.click();
  assert.deepEqual(await client.evaluate(() => globalThis.openedUrls), [first.url]);
  await shown(first.url, first.id);

  async function checkSize(full) {
    await page.waitForFunction(expected => !!document.fullscreenElement === expected &&
      document.querySelector('[data-browser=fullscreen]').getAttribute('aria-pressed') === String(expected), full);
    await until(full ? 'fullscreen page' : 'restored dock', views => views.find(v =>
      v.id === first.id && v.visible && (full ? v.bounds.x === 0 && Math.abs(v.bounds.width - v.windowWidth) <= 2
        : Math.abs(v.bounds.width - width) <= 2 && Math.abs(v.bounds.x - x) <= 2)));
    assert.equal((await shown(first.url, first.id)).title, first.title, 'fullscreen must not reload the tab');
  }
  await fullscreen.click();
  await checkSize(true);
  await fullscreen.click();
  await checkSize(false);
  await fullscreen.click();
  await checkSize(true);
  await address.press('Escape');
  await checkSize(false);
  await fullscreen.click();
  await checkSize(true);
  await client.evaluate(({ webContents }, id) => {
    const guest = webContents.fromId(id);
    guest.focus();
    guest.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
    guest.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
  }, first.id);
  await checkSize(false);
  const { debugPort, prefs, ...security } = await client.evaluate(({ app, webContents, session }, id) => {
    const wc = webContents.fromId(id), p = wc.getLastWebPreferences?.();
    return { isolated: wc.session !== session.defaultSession, persistent: wc.session.isPersistent(), attached: wc.debugger.isAttached(),
      preloads: wc.session.getPreloadScripts().length, prefs: p && [!!p.preload, p.nodeIntegration, p.contextIsolation, p.sandbox],
      debugPort: app.commandLine.getSwitchValue('remote-debugging-port') };
  }, first.id);
  // Playwright itself launches Electron with --remote-debugging-port=0. The app must not configure a fixed port.
  assert.ok(['', '0'].includes(debugPort));
  assert.deepEqual(security, { isolated: true, persistent: true, attached: true, preloads: 0 });
  if (prefs) assert.deepEqual(prefs, [false, false, true, true]); // Electron's internal getter isn't public API
  await browser({ action: 'screenshot' });
  assert.ok(turn.result.content.some(b => b.type === 'image' && b.source?.data?.length > 100));
  const snapshot = await browser({ action: 'snapshot' });
  const tabId = /\b(t[0-9a-f]+) http:\/\//i.exec(snapshot)?.[1];
  const note = /textbox "Note" \[ref=(e\d+)\]/.exec(snapshot)?.[1];
  const ref = /button "Stamp" \[ref=(e\d+)\]/.exec(snapshot)?.[1];
  assert.ok(tabId && note && ref, snapshot);
  assert.match(await browser({ steps: [{ action: 'type', ref: note, text: 'ink' }, { action: 'click', ref }, { action: 'text' }] }), /Stamped ink/);

  const manual = `${base}/manual`, spare = `${base}/spare`;
  await enter(manual); await shown(manual, first.id);
  await control('back'); await shown(`${base}/start`, first.id);
  await control('forward'); const before = await shown(manual, first.id);
  await control('reload'); const reloaded = await shown(manual, first.id, before.title);
  await control('new');
  await tabs.nth(1).waitFor();
  // The UI draws the blank placeholder itself until there's a URL to show.
  const extra = await until('new blank tab', vs => vs.find(v => v.url === 'about:blank' && !v.loading));
  assert.equal(await address.inputValue(), '');
  assert.equal(await external.isDisabled(), true);
  assert.notEqual(extra.id, first.id);
  await enter(spare); await shown(spare, extra.id);
  assert.equal(await tabs.count(), 2);
  assert.match(await browser({ action: 'text' }), /Spare-body/);
  await panel.locator('.browser-tab[aria-selected=false]').click();
  await shown(manual, first.id);
  assert.match(await browser({ action: 'text' }), /Manual-body/);
  await browser({ action: 'switch', tab: 'Spare' });
  await shown(spare, extra.id);
  await external.click();
  assert.deepEqual(await client.evaluate(() => globalThis.openedUrls), [first.url, spare]);
  await selected.locator('[data-browser=close]').click();
  await gone(extra.id);
  await shown(manual, first.id);
  assert.equal(await tabs.count(), 1);

  // Try both entry points. A javascript: URL could execute without changing the URL, so also check the title.
  for (const url of ['app://claude-pro/', pathToFileURL(file).href, "javascript:void(document.title='Forbidden')", 'data:text/html,Forbidden']) {
    await enter(url);
    await panel.locator('.browser-notice.error').waitFor();
    await address.press('Escape');
    assert.equal(await address.inputValue(), manual);
    assert.doesNotMatch(await browser({ action: 'navigate', url }, true), /file-canary/);
  }
  const probe = await browser({ action: 'eval', script: `[location.href, document.title, typeof cpd, typeof process, typeof require, typeof Buffer].join('|')` });
  assert.ok(probe.includes(`${manual}|${reloaded.title}|undefined|undefined|undefined|undefined`), probe);
  await hide(toggle, first.id);
  await toggle.click(); await shown(manual, first.id);
  await hide(page.locator('[data-h=close]'), first.id);
  await show.click(); await shown(manual, first.id);

  // Same workspace, different owner. An unrelated live session must not even enumerate the first tab or app shell.
  const b = await live();
  assert.notEqual(a, b);
  await until('hide first session', vs => vs.find(v => v.id === first.id && !v.visible));
  await browser({ action: 'open', url: `${base}/other` });
  const other = await shown(`${base}/other`);
  assert.notEqual(other.id, first.id);
  assert.equal(await tabs.count(), 1);
  const listed = await browser({ action: 'tabs' });
  assert.ok(listed.includes(`${base}/other`), listed);
  assert.doesNotMatch(listed, /app:\/\/|Manual/i);
  for (const tab of ['Manual', 'app://claude-pro/']) {
    assert.doesNotMatch(await browser({ action: 'switch', tab }, true), /Manual-body|file-canary/);
  }
  await browser({ action: 'disconnect' }); // dropping the CDP connection keeps the page; closing the tab destroys it
  assert.match(await browser({ action: 'text' }), /Other-body/);
  await browser({ action: 'close' });
  await gone(other.id);
  await tabs.first().waitFor({ state: 'detached' });
  await browser({ action: 'switch', tab: tabId }, true); // even with A's actual tool id and no local id collision
  await browser({ action: 'text' }, true);
  await live(a);
  assert.match(await browser({ action: 'snapshot' }), /Manual-body/);
  assert.equal((await shown(manual, first.id)).title, reloaded.title);
  // Start manually before a conversation exists. Its first tool call must see the same page.
  await hide(page.locator('[data-h=close]'), first.id);
  await page.evaluate(cwd => { localStorage.setItem('cpNewDir', cwd); location.hash = '#/new'; }, project);
  await page.locator('#ncomp textarea').waitFor();
  await page.locator('[data-show-browser]').click();
  await enter(`${base}/start`);
  const draft = await shown(`${base}/start`);
  await address.press('Control+r');
  await shown(`${base}/start`, draft.id, draft.title);
  assert.match(await browser({ action: 'text' }, false, '#ncomp textarea'), /Start-body/);
  await shown(`${base}/start`, draft.id);
  await hide(page.locator('[data-h=close]'), draft.id);
  await browser({ action: 'switch', tab: 'Start' });
  await shown(`${base}/start`, draft.id);
  assert.deepEqual(errors, []);
  console.log('PASS embedded Browser: fullscreen, external handoff, model, dock, history, tabs, security, session isolation and cleanup');
} finally {
  site.close();
  model?.close();
  await client?.close();
}
