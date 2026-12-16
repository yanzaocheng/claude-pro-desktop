import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const base = path.resolve(import.meta.dirname, '../.test-data');
fs.mkdirSync(base, { recursive: true });
const dir = fs.mkdtempSync(path.join(base, 'managed-shell-'));
Object.assign(process.env, { CPD_USER_DATA: dir, CLAUDE_PRO_CONFIG_DIR: path.join(dir, 'data'),
  CLAUDE_PRO_IMPORT_FROM: path.join(dir, 'empty'), CLAUDE_PRO_ONLINE: '0' });
after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
const { startShell, endShells, viewShell, managedShells, readShell, controlShell, releaseShells, adoptShells,
  hasShellHistory, shellsDir } = await import('../src/core/shells.js');
const { findShell, childEnv } = await import('../src/utils/shell.js');
const { routes, useHost } = await import('../src/web/api.js');
const shell = findShell({ env: {} });

async function fixture(t, stdin) {
  const owner = randomUUID(), sessionId = randomUUID();
  const command = 'echo hello';
  const id = startShell({ owner, sessionId, command, description: 'demo', cwd: dir, env: childEnv(), shell, stdin, projectService: true });
  t.after(() => endShells(owner));
  const list = () => managedShells(owner, sessionId);
  for (let i = 0; i < 100 && list()[0].status === 'running'; i++) await sleep(50);
  const [{ uid, status }] = list();
  assert.equal(status, 'completed');
  return { id, uid, owner, sessionId, list, command };
}

test('old sessions list project servers, not build, test or throwaway processes', t => {
  const owner = randomUUID(), sessionId = randomUUID();
  fs.mkdirSync(shellsDir(), { recursive: true });
  t.after(() => endShells(owner));
  const records = [
    ['npm run build', '构建正式版'],
    ['npm run test', '复测导出时序修复并跑全部回归测试'],
    ['python -m pytest && npm run lint', '执行完整 Python 自动测试与前端检查'],
    ['npm install', '安装项目依赖'],
    ['npm start', '在测试端口启动共享 HTTP 与 WebSocket 服务'],
    ['npm run dev', '以隔离的内存数据库启动联调服务'],
    ['node server.js', '启动临时服务验证功能'],
    ['npm start', '启动服务', false],
    ['npm start && npm test', '启动项目后执行检查'],
    ['pnpm run dev --host', '上一次启动前端'],
    ['cd F:/StarfallArena && npm run build && npm start', '构建正式版并在本机 5188 启动联机服务'],
    ['PORT=5188 node server.js', '在后台启动本地 Node.js 服务'],
    ['pnpm run dev --host', '开发环境'],
    ['python -m http.server 8000', '预览'],
    ['myapp listen', '后台 API', true],
  ];
  for (const [i, [command, description, projectService]] of records.entries()) {
    const uid = randomUUID();
    fs.writeFileSync(path.join(shellsDir(), `${uid}.json`), JSON.stringify({
      uid, id: `bash_${i + 1}`, sessionId, command, description, cwd: dir, projectService,
      status: 'killed', startedAt: i, released: Date.now(),
    }));
  }
  assert.equal(adoptShells({ owner, sessionId }).adopted, records.length);
  assert.deepEqual(managedShells(owner, sessionId).map(s => s.label), [
    '后台 API', '预览', '开发环境', '在后台启动本地 Node.js 服务', '构建正式版并在本机 5188 启动联机服务',
  ]);
  assert.equal(hasShellHistory(owner, sessionId), true);
  assert.equal(hasShellHistory(owner, 'unrelated'), false);
});

test('log viewers do not consume BashOutput and reads remain bounded after a log reset', async t => {
  const { uid, id, owner, sessionId } = await fixture(t);
  const read = offset => viewShell(uid, owner, sessionId, offset);
  const first = await read();
  assert.match(first.text, /hello/);
  assert.equal((await read(first.offset)).text, '');
  assert.equal((await read()).text, first.text);
  assert.equal(readShell(id, owner).text, first.text);
  assert.equal(readShell(id, owner).text, '');
  const file = path.join(shellsDir(), `${uid}.log`);
  fs.appendFileSync(file, '\x1b[31m新日志\x1b[0m\n');
  assert.equal((await read(first.offset)).text, '新日志\n');
  fs.writeFileSync(file, 'a');
  assert.equal((await read(first.offset)).reset, true);
  fs.writeFileSync(file, 'b'.repeat(1024 * 1024));
  const last = await read();
  assert.ok(last.reset && last.truncated);
  assert.equal(last.text.length, 128 * 1024);
  assert.equal(last.offset, 1024 * 1024);
  await assert.rejects(viewShell(uid, null, sessionId), { status: 404 });
  await assert.rejects(viewShell(uid, owner, 'other'), { status: 404 });
});

test('a running command can print a UTF-8 prompt in chunks without a final newline', async t => {
  const owner = randomUUID(), sessionId = randomUUID();
  const node = process.execPath.replaceAll('\\', '/');
  startShell({ owner, sessionId, shell, env: childEnv(), cwd: dir, command: `"${node}" -e "setTimeout(()=>{},15000)"` });
  t.after(() => endShells(owner));
  // Temporary work is still manageable when it blocks an update, not a project service.
  assert.deepEqual(managedShells(owner, sessionId), []);
  const [{ uid }] = managedShells(owner, sessionId, { runningOnly: true });
  const log = path.join(shellsDir(), `${uid}.log`);
  const utf8 = Buffer.from('就绪');
  fs.appendFileSync(log, utf8.subarray(0, 4));
  const first = await viewShell(uid, owner, sessionId);
  assert.equal(first.shell.status, 'running');
  assert.ok(!first.text.includes('�'));
  fs.appendFileSync(log, utf8.subarray(4));
  const second = await viewShell(uid, owner, sessionId, first.offset);
  assert.equal(first.text + second.text, '就绪');
  assert.equal(second.offset, utf8.length);
  const stopped = await controlShell(uid, owner, sessionId, 'stop', {}, () => true);
  assert.equal(stopped.status, 'killed');
  assert.equal(hasShellHistory(owner, sessionId), false);
  assert.deepEqual(managedShells(owner, sessionId, { runningOnly: true }), []);
});

test('history survives handoff; stale requests and concurrent starts cannot run duplicates', async t => {
  const { uid, owner, sessionId, command } = await fixture(t);
  const next = randomUUID();
  releaseShells(owner, sessionId);
  assert.equal(adoptShells({ owner: next, sessionId }).adopted, 1);
  t.after(() => endShells(next));
  assert.equal(hasShellHistory(next, sessionId), true);
  const launch = () => controlShell(uid, next, sessionId, 'start', { env: {} }, () => true);
  await assert.rejects(controlShell(uid, owner, sessionId, 'start', {}, () => true), { status: 404 });
  await assert.rejects(controlShell(uid, next, sessionId, 'start', {}, () => false), { status: 409 });
  const [a, b] = await Promise.allSettled([launch(), launch()]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.reason.status, 409);
  assert.notEqual(a.value.uid, uid);
  assert.equal(a.value.command, command);
  assert.equal(a.value.cwd, dir);
  assert.deepEqual(managedShells(next, sessionId).map(s => s.uid), [a.value.uid]);
  await assert.rejects(launch(), { status: 409 });
  for (let i = 0; i < 100 && !hasShellHistory(next, sessionId); i++) await sleep(50);
  assert.equal(hasShellHistory(next, sessionId), true);
});

test('stdin is never recorded or replayed', async t => {
  const { owner, sessionId, uid, list } = await fixture(t, 'do-not-save-input');
  assert.equal(list()[0].restartable, false);
  assert.ok(!fs.readFileSync(path.join(shellsDir(), `${uid}.json`), 'utf8').includes('do-not-save-input'));
  await assert.rejects(controlShell(uid, owner, sessionId, 'start', {}, () => true), /标准输入/);
});

test('only a local live owner can inspect a run; mutation routes cannot inject commands or race the update gate', async t => {
  const { owner, sessionId, uid } = await fixture(t);
  const peer = 'abc012345678', session = { owner, peers: { id: peer }, store: { id: sessionId }, sessionLabel: () => 'Demo' };
  const host = { sessions: new Set([session]) };
  useHost(host);
  t.after(() => useHost(null));
  const call = async (method, name, body) => {
    const url = new URL(name, 'app://claude-pro');
    for (const [verb, pattern, handler] of routes) {
      const match = pattern.exec(url.pathname);
      if (match && method === verb) return handler({}, match.slice(1), body, url);
    }
    assert.fail('missing route');
  };
  const prefix = `/api/live/${peer}/shells`;
  const { shells } = await call('GET', prefix);
  assert.equal(shells[0].uid, uid);
  assert.equal(shells[0].command, undefined);
  assert.equal((await call('GET', '/api/background-shells')).shells.length, 0);
  await assert.rejects(call('GET', `${prefix}/${uid}?offset=-1`), { status: 400 });
  await assert.rejects(call('POST', `${prefix}/${uid}/start`, { command: 'echo injected' }), { status: 400 });
  host.updating = true;
  await assert.rejects(call('POST', `${prefix}/${uid}/start`, {}), { status: 409 });
  session.exiting = true;
  await assert.rejects(call('GET', `${prefix}/${uid}`), { status: 404 });
});
