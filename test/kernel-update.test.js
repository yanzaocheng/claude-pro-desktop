import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUpdateGate } from '../electron/kernel-update.js';
import { callHandler, ShimResponse } from '../src/desktop/http-shim.js';

// Use the real host, kernel, control, background-task and transcript methods, without starting
// the console, a session, a model or a tool. Isolate config before importing any of them.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-kernel-update-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
Object.assign(process.env, {
  CPD_USER_DATA: root, CLAUDE_PRO_CONFIG_DIR: path.join(root, 'data'), CLAUDE_PRO_IMPORT_FROM: path.join(root, 'import'),
  CLAUDE_PRO_DESKTOP: '1', CLAUDE_PRO_ONLINE: '0',
});
const { SessionHost } = await import('../src/web/host.js');
const { SessionKernel } = await import('../src/session/kernel.js');
const { BackgroundTasks } = await import('../src/core/tasks.js');

function session(host) {
  const s = new SessionKernel({ flags: {}, cwd: root, holder: host });
  s.loginTimer = {}; // begin() reached
  s.runtime = {
    agent: { notifications: [], messages: [] }, config: { owner: s.store.id }, tasks: new BackgroundTasks(),
    mcp: { clients: new Map() }, trace: { flush: async () => {} },
  };
  host.sessions.add(s);
  return s;
}

function setup(options) {
  const host = new SessionHost();
  host.close(); // no periodic housekeeping
  const replies = [];
  const gate = createUpdateGate((m) => replies.push(m), options);
  return { host, s: session(host), replies, gate };
}
const success = (id) => ({ type: 'update-lock-result', id, ok: true });
function denied(m, id) {
  assert.deepEqual(m, { type: 'update-lock-result', id, ok: false, message: m.message });
  assert.match(m.message, /[\u4e00-\u9fff]/);
  assert.doesNotMatch(m.message, /PRIVATE/);
}

const send = { method: 'POST', url: '/api/live/abcd01234567/send' };
async function blocked(gate, request = send) {
  const res = await callHandler((req, res) => gate.request(req, res, () => assert.fail('write ran')), request);
  assert.equal(res.status, 409);
  assert.match(JSON.parse(res.body).error, /更新/);
}

test('idle open sessions, past tasks and idle child processes do not block; only the owner can unlock', async () => {
  const { host, s, replies, gate } = setup();
  s.used = true;
  s.liveFeed = { active: true };
  s.agent.lastTask = { phase: 'completed' };
  s.runtime.mcp.clients.set('tool', { status: 'connected', transport: { child: { exitCode: null }, pending: new Map() } });
  session(host).agent.lastTask = { phase: 'cancelled' };
  await gate.lock('1', host);
  await gate.lock(1.2, host);
  await gate.lock(1, host);
  assert.deepEqual(replies, [success(1)]);
  assert.equal(host.updating, true);
  await gate.lock(2, host);
  denied(replies[1], 2);
  gate.unlock(2);
  gate.unlock('1');
  await blocked(gate);
  await blocked(gate, { method: 'PUT', url: '/api/fs/write' });
  await blocked(gate, { method: 'DELETE', url: '/api/trash' });
  for (const url of ['/api/workspace/events', '/api/live/abcd01234567/events', '/api/ping', '/api/live']) {
    assert.equal(await gate.request({ method: 'GET', url }, null, () => 'ok'), 'ok');
  }
  for (const url of ['/api/fs/lists', '/api/live/abcd01234567/output?x=1']) {
    assert.equal(await gate.request({ method: 'POST', url }, null, () => 'ok'), 'ok');
  }
  gate.unlock(1);
  assert.equal(host.updating, false);
  assert.equal(await gate.request(send, null, () => 'sent'), 'sent');
});

test('startup and all live work refuse before acquiring; no session or tool details in IPC', async () => {
  for (const change of [
    (s, h) => { h.launching = 1; }, (s, h) => { h.recovering = true; }, (s, h) => { h.restarting = true; },
    (s, h) => h.requests.set(s, {}), (s) => { s.runtime = null; }, (s) => { s.loginTimer = null; },
    (s) => s.control.claim(), (s) => { s.control.busy = true; }, (s) => s.queue.push({ text: 'PRIVATE' }),
    (s) => s.dialogs.push({ question: 'PRIVATE' }), (s) => { s.agent.task = { phase: 'waiting_model' }; },
    (s) => { s.agent.lastTask = { phase: 'waiting_user' }; }, (s) => { s.agent.lastTask = { phase: 'waiting_agent' }; },
    (s) => s.agent.notifications.push({ text: 'PRIVATE' }), (s) => s.active.push({ status: 'running' }),
    (s) => s.pendingToolBlocks.set(0, { partial: 'PRIVATE' }), (s) => { s.open.thinking = true; },
    (s) => { s.runningShells = () => 1; },
    (s) => s.runtime.mcp.clients.set('PRIVATE', { transport: { pending: new Map([[1, {}]]) } }),
    (s) => { s.working = () => { throw Error('PRIVATE'); }; },
  ]) {
    const { host, gate, replies } = setup();
    change(session(host), host); // second session busy
    await gate.lock(3, host);
    denied(replies[0], 3);
    assert.equal(host.updating, false);
  }
  const { gate, replies, host } = setup();
  await gate.lock(4, null);
  denied(replies[0], 4);
  host.updating = true;
  await gate.lock(5, host);
  denied(replies[1], 5);
  gate.unlock(5);
  assert.equal(host.updating, true); // belongs to somebody else
});

test('a running subagent is not stopped; retained task history is idle', async () => {
  const { host, s, gate, replies } = setup();
  const worker = Promise.withResolvers();
  const task = s.runtime.tasks.start({ description: 'PRIVATE', run: () => worker.promise });
  await gate.lock(5, host);
  denied(replies[0], 5);
  assert.equal(task.ctrl.signal.aborted, false);
  worker.resolve({ text: 'done' });
  await task.promise;
  await gate.lock(6, host);
  assert.deepEqual(replies[1], success(6));
  gate.unlock(6);
});

test('an aborted response is not a settled write; a long-lived read is not a write', async () => {
  const { host, gate, replies } = setup();
  const write = Promise.withResolvers(), read = Promise.withResolvers();
  const stream = gate.request({ method: 'GET', url: '/api/workspace/events' }, null, () => read.promise);
  const res = new ShimResponse(() => {});
  const pending = gate.request({ method: 'POST', url: '/api/desktop/import' }, res, () => write.promise);
  res.destroy();
  await gate.lock(7, host);
  denied(replies[0], 7);
  write.reject(Error('aborted'));
  await assert.rejects(pending, /aborted/);
  await gate.lock(8, host);
  assert.deepEqual(replies[1], success(8));
  gate.unlock(8);
  read.resolve();
  await stream;
});

test('close admission before flushing every store and trace; recheck for work before OK', async () => {
  const { host, s, gate, replies } = setup();
  const trace = Promise.withResolvers(), store = Promise.withResolvers();
  s.runtime.trace.flush = () => trace.promise;
  session(host).store.flush = () => store.promise;
  const pending = gate.lock(9, host);
  assert.equal(host.updating, true);
  await blocked(gate, { method: 'POST', url: '/api/live/new' });
  store.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(replies, []);
  s.queue.push({ text: 'PRIVATE' });
  trace.resolve();
  await pending;
  denied(replies[0], 9);
  assert.equal(host.updating, false);
});

test('recover a lost write after drain; refuse failed recovery, thrown flush and lost IPC', async () => {
  const { host, s, gate, replies } = setup();
  s.agent.messages = [{ role: 'user', content: 'fixture' }];
  s.store.flush = async () => { s.store.lost = true; };
  await gate.lock(10, host);
  clearTimeout(s.store.compactTimer);
  assert.deepEqual(replies[0], success(10));
  assert.deepEqual(s.store.constructor.load(s.store.file).messages, s.agent.messages);
  gate.unlock(10);
  s.store.reset = () => { s.store.lost = true; };
  await gate.lock(11, host);
  denied(replies[1], 11);
  assert.equal(host.updating, false);
  s.store.flush = async () => { throw Error('PRIVATE'); };
  await gate.lock(12, host);
  denied(replies[2], 12);
  assert.equal(host.updating, false);
  host.sessions.clear();
  await createUpdateGate(() => { throw Error('disconnected'); }).lock(13, host);
  assert.equal(host.updating, false);
});

test('matching cancel, timeout and missing shutdown release; stale flush cannot affect a newer lock', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { host, s, gate, replies } = setup({ timeoutMs: 100, leaseMs: 500 });
  const stuck = Promise.withResolvers();
  s.store.flush = () => stuck.promise;
  const cancelled = gate.lock(14, host);
  gate.unlock(14);
  const slow = gate.lock(15, host);
  await cancelled;
  assert.equal(host.updating, true);
  t.mock.timers.tick(100);
  await slow;
  denied(replies[0], 15);
  assert.equal(host.updating, false);
  s.store.flush = async () => {};
  await gate.lock(16, host);
  stuck.resolve();
  await new Promise(setImmediate);
  assert.deepEqual(replies.slice(1), [success(16)]);
  assert.equal(host.updating, true);
  t.mock.timers.tick(500);
  assert.equal(host.updating, false);
  assert.equal(await gate.request(send, null, () => 'sent'), 'sent');
});
