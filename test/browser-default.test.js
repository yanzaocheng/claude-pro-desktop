import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

const base = path.resolve(import.meta.dirname, '../.test-data');
fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'browser-default-'));
Object.assign(process.env, {
  CPD_USER_DATA: dir, CLAUDE_PRO_CONFIG_DIR: path.join(dir, 'config'), CLAUDE_PRO_IMPORT_FROM: path.join(dir, 'import'),
  CLAUDE_PRO_DESKTOP: '0', CLAUDE_PRO_BROWSER: '', CLAUDE_PRO_ONLINE: '0',
});
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

// Import only after isolating config. No Electron, browser, broker or listening socket.
const { Cdp } = await import('../src/browser/cdp.js');
const { setEmbeddedBrowserPort } = await import('../src/browser/embedded.js');
const { browserSessionFor, closeBrowserSession, resolveBrowser } = await import('../src/browser/session.js');
const { makeBrowserTool, browserToolEnabled } = await import('../src/tools/browser.js');
const tool = makeBrowserTool();
const page = (targetId) => ({ targetId, type: 'page', title: targetId, url: 'about:blank' });

function bridge(t, ...ids) {
  const port = new EventEmitter();
  const main = {
    sent: [], targetInfos: ids.map(page), activeTargetId: ids[0],
    receive(data) { port.emit('message', { data }); },
    reply(channel, message) { main.receive({ type: 'browser-response', channel, message }); },
    methods() { return main.sent.map((m) => m.message?.method || m.type); },
  };
  port.postMessage = (m) => {
    main.sent.push(m);
    if (m.type === 'browser-disconnect') return;
    queueMicrotask(() => {
      assert.equal(m.type, 'browser-command');
      if (main.intercept?.(m)) return;
      const { id, method, params, sessionId } = m.message;
      let result = {};
      switch (method) {
        case 'Target.getTargets': result = { targetInfos: main.targetInfos, activeTargetId: main.activeTargetId }; break;
        case 'Target.attachToTarget': result = { sessionId: `cdp-${params.targetId}` }; break;
        case 'Target.activateTarget': main.activeTargetId = params.targetId; break;
        case 'Page.getFrameTree': result = { frameTree: { frame: { id: 'frame', url: 'about:blank' } } }; break;
        case 'Runtime.evaluate': result = { result: { value: `${m.scope}/${sessionId}` } }; break;
        case 'Page.captureScreenshot': result = { data: 'AA==' }; break;
        case 'Accessibility.getFullAXTree': result = { nodes: [] }; break;
      }
      main.reply(m.channel, { id, result });
    });
  };
  setEmbeddedBrowserPort(port);
  t.after(() => setEmbeddedBrowserPort(null));
  return main;
}

function client(t, sessionId = 'one') {
  const config = { owner: randomUUID(), sessionId, env: {} };
  const session = browserSessionFor(config.owner);
  t.after(() => closeBrowserSession(config.owner));
  const external = t.mock.method(session, 'connectExternal', () => {
    const ws = {
      send(text) {
        const { id, method } = JSON.parse(text);
        const result = method === 'Target.getTargets' ? { targetInfos: [page('external')] } : {};
        ws.onmessage({ data: JSON.stringify({ id, result }) });
      },
      close() {},
    };
    return new Cdp(ws);
  });
  return { config, session, external, call: (input) => tool.call(input, { config }) };
}

test('without a desktop bridge Node retains the current external browser', async () => {
  const edge = { name: 'edge', url: 'ws://edge.invalid/' };
  assert.equal(await resolveBrowser(undefined, {}, null, null, edge), edge);
  await assert.rejects(resolveBrowser('own', {}), /no browser of its own/);
});

test('desktop defaults and aliases ignore remembered external profiles; empty tabs stay empty', async (t) => {
  const main = bridge(t);
  const { call, config, session, external } = client(t);
  session.preferred = { name: 'chrome', dir };
  for (const browser of [undefined, 'auto', 'own', 'builtin', 'embedded']) {
    const r = await call({ action: 'tabs', browser, sessionId: 'spoofed', scope: 's:spoofed' });
    assert.match(r.content, /built-in browser \(0\)/);
  }
  config.env.CLAUDE_PRO_BROWSER = ' OWN ';
  assert.match((await call({ action: 'text' })).content, /no tab is selected/);
  const { channel } = main.sent[0];
  assert.match(channel, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.deepEqual(main.sent[0], { type: 'browser-command', channel, scope: 's:one', message: { id: 1, method: 'Target.setDiscoverTargets', params: { discover: true } } });
  assert.ok(main.sent.every((m) => m.channel === channel && m.scope === 's:one'));
  assert.deepEqual(main.methods(), ['Target.setDiscoverTargets', ...Array(6).fill('Target.getTargets')]);
  assert.equal(external.mock.callCount(), 0);
});

test('follow manual selection once per call, attach lazily and never steal focus for reads', async (t) => {
  const main = bridge(t, 'first', 'second');
  const { call, session } = client(t);
  assert.match((await call({ action: 'tabs' })).content, /\[current\] first/);
  assert.deepEqual(main.methods(), ['Target.setDiscoverTargets', 'Target.getTargets']);
  assert.equal((await call({ action: 'text' })).content, 's:one/cdp-first');
  main.activeTargetId = 'second';
  assert.equal((await call({ steps: [{ action: 'tabs' }, { action: 'text' }] })).isError, false);
  assert.equal(session.current.targetId, 'second');
  assert.equal((await call({ action: 'screenshot' })).isError, false);
  assert.equal(main.methods().filter((m) => m === 'Target.attachToTarget').length, 2);
  assert.ok(!main.methods().some((m) => /activateTarget|FocusEmulation|setWebLifecycleState/.test(m)));
  const { channel } = main.sent[0];
  main.reply(channel, { method: 'Target.detachedFromTarget', params: { sessionId: 'cdp-second' } });
  assert.equal((await call({ action: 'text' })).content, 's:one/cdp-second');
  assert.equal(main.methods().filter((m) => m === 'Target.attachToTarget').length, 3);
  main.reply(channel, { method: 'Page.javascriptDialogOpening', sessionId: 'cdp-second', params: { type: 'alert', message: 'pause' } });
  assert.match((await call({ action: 'text' })).content, /pause/);
  assert.equal((await call({ steps: [{ action: 'switch', tab: 'first' }, { action: 'text' }] })).isError, false);
  assert.equal(main.activeTargetId, 'first');
});

test('a popup does not redirect later steps, but can be selected on the next call', async (t) => {
  const main = bridge(t, 'original');
  const { call, session } = client(t);
  main.intercept = ({ channel, message }) => {
    if (message.method !== 'Runtime.evaluate') return;
    main.intercept = null;
    const targetInfo = { ...page('popup'), openerId: 'original' };
    main.targetInfos.push(targetInfo);
    main.activeTargetId = 'popup';
    main.reply(channel, { method: 'Target.targetCreated', params: { targetInfo } });
  };
  const r = await call({ steps: [{ action: 'eval', script: 'window.name', sessionId: 'other' }, { action: 'text' }] });
  assert.match(r.content, /2\. s:one\/cdp-original/);
  assert.equal(session.tabs.size, 2);
  assert.equal(main.methods().filter((m) => m === 'Target.getTargets').length, 1);
  assert.equal((await call({ action: 'text' })).content, 's:one/cdp-popup');
});

test('explicit and configured external browsers work, but are not sticky desktop defaults', async (t) => {
  const main = bridge(t);
  const { call, config, external } = client(t);
  const browser = 'ws://external.invalid/devtools/browser/mock';
  await call({ action: 'tabs' });
  assert.match((await call({ action: 'tabs', browser })).content, /external —/);
  assert.equal(external.mock.calls[0].arguments[0].url, browser);
  assert.deepEqual(main.sent.at(-1), { type: 'browser-disconnect', channel: main.sent[0].channel });
  assert.match((await call({ action: 'tabs' })).content, /built-in browser/);
  config.env.CLAUDE_PRO_BROWSER = browser;
  assert.match((await call({ action: 'tabs' })).content, /external —/);
  assert.match((await call({ action: 'tabs', browser: 'auto' })).content, /built-in browser/);
  assert.equal(external.mock.callCount(), 2);
  for (const name of ['edge', 'chrome', 'brave', 'chromium']) {
    const current = { name, url: browser };
    assert.equal(await resolveBrowser(name, {}, null, null, current), current);
  }
});

test('off beats an existing connection and explicit choices; no session id from input or owner', async (t) => {
  const main = bridge(t);
  const { call, config, external } = client(t);
  config.sessionId = undefined;
  assert.match((await call({ action: 'tabs', sessionId: 'other' })).content, /needs a session id/);
  assert.equal((await call({ action: 'tabs', browser: { embedded: true, scope: 's:other' } })).isError, true);
  assert.equal(main.sent.length, 0);
  config.sessionId = 'trusted';
  await call({ action: 'tabs' });
  config.env.CLAUDE_PRO_BROWSER = ' OFF ';
  assert.equal(browserToolEnabled(config), false);
  for (const browser of [undefined, 'builtin', 'edge']) assert.match((await call({ action: 'tabs', browser })).content, /turned off/);
  assert.equal(main.sent.length, 2);
  assert.equal(external.mock.callCount(), 0);
});

test('concurrent scopes, same-owner session change, disconnect and late events are isolated', async (t) => {
  const main = bridge(t, 'same-id');
  const a = client(t, 'a');
  const b = client(t, 'b');
  const read = (c) => c.call({ action: 'text' }).then((r) => r.content.split('\n').at(-1));
  assert.deepEqual(await Promise.all([read(a), read(b)]), ['s:a/cdp-same-id', 's:b/cdp-same-id']);
  const old = main.sent.find((m) => m.scope === 's:a').channel;
  const other = main.sent.find((m) => m.scope === 's:b').channel;
  assert.notEqual(old, other);
  a.config.sessionId = 'resumed';
  assert.equal(await read(a), 's:resumed/cdp-same-id');
  const fresh = main.sent.at(-1).channel;
  assert.notEqual(old, fresh);
  assert.ok(main.sent.some((m) => m.type === 'browser-disconnect' && m.channel === old));
  main.receive({ type: 'browser-closed', channel: old });
  main.reply(other, { method: 'Target.targetDestroyed', params: { targetId: 'same-id' } });
  assert.equal(b.session.current, null);
  assert.equal(a.session.current.targetId, 'same-id');
  const before = main.sent.length;
  await a.call({ action: 'disconnect' });
  assert.deepEqual(main.sent.slice(before), [{ type: 'browser-disconnect', channel: fresh }]);
  assert.equal(await read(a), 's:resumed/cdp-same-id');
  assert.notEqual(main.sent.at(-1).channel, fresh);
  closeBrowserSession(b.config.owner);
  assert.deepEqual(main.sent.at(-1), { type: 'browser-disconnect', channel: other });
  assert.ok(!main.methods().includes('Target.closeTarget'));
});

test('discovery errors and remote close reject pending commands; retries use fresh channels, never external', async (t) => {
  const main = bridge(t, 'active');
  const { call, session, external } = client(t);
  main.intercept = ({ channel, message }) => {
    main.reply(channel, { id: message.id, error: { message: 'discovery failed' } });
    return true;
  };
  assert.match((await call({ action: 'tabs' })).content, /discovery failed/);
  assert.equal(session.connected, false);
  main.intercept = ({ channel, message }) => {
    if (message.method !== 'Target.getTargets') return;
    main.receive({ type: 'browser-closed', channel });
    return true;
  };
  assert.match((await call({ action: 'tabs' })).content, /closed the connection/);
  assert.equal(session.connected, false);
  main.intercept = null;
  assert.match((await call({ action: 'text' })).content, /s:one\/cdp-active$/);
  assert.equal(new Set(main.sent.map((m) => m.channel)).size, 3);
  assert.equal(main.methods().filter((m) => m === 'browser-disconnect').length, 1);
  assert.equal(external.mock.callCount(), 0);
});
