import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { connectTerminal, openProjectTerminal } from '../electron/project-terminal.js';

const win = process.platform === 'win32';
function folder(t) {
  const root = path.resolve(import.meta.dirname, '../.test-data');
  fs.mkdirSync(root, { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, "中文 project & ' $() [a]; "));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true, maxRetries: 5 }));
  return dir;
}

test('project launcher rejects invalid, remote, missing and non-directory locations', { skip: !win }, async t => {
  const dir = folder(t);
  const file = path.join(dir, 'file.txt');
  fs.writeFileSync(file, 'test');
  let calls = 0;
  for (const val of [null, 42, '', '.', 'relative', 'C:relative', '\\\\server\\share', '//server/share', '\\\\?\\C:\\tmp',
    'file:///C:/foo', dir + '\\n', path.join(dir, 'missing'), file]) {
    await assert.rejects(openProjectTerminal(val, () => ++calls), /目录/);
  }
  assert.equal(calls, 0);
});

test('the directory is data, never a shell command; launcher errors do not leak the environment', { skip: !win }, async t => {
  const dir = folder(t);
  let calls = 0;
  await openProjectTerminal(dir.replaceAll('\\', '/'), async (exe, args, options) => {
    calls++;
    assert.ok(path.isAbsolute(exe));
    assert.equal(path.basename(exe), 'powershell.exe');
    assert.ok(!args.join(' ').includes(path.basename(dir)));
    assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoExit', '-Command']); // the user's $PROFILE loads, as in VS Code
    assert.match(args.at(-1), /Set-Location -LiteralPath \$env:CPD_TERMINAL_CWD/);
    assert.match(args.at(-1), /Remove-Item Env:CPD_TERMINAL_CWD/);
    assert.equal(options.cwd, path.dirname(exe));
    assert.equal(options.env.TERM, 'xterm-256color');
    assert.equal(options.env.CPD_TERMINAL_CWD, fs.realpathSync.native(dir));
    assert.equal(options.env.CPD_USER_DATA, undefined);
    assert.equal(options.env.ELECTRON_RUN_AS_NODE, undefined);
  });
  assert.equal(calls, 1);
  await assert.rejects(openProjectTerminal(dir, () => { throw Error('private details'); }), /^Error: 无法启动 PowerShell/);
});

// main.js's session for one tab, with a simulated utility process
function tab(closed = false) {
  const posted = [], sent = [];
  const worker = Object.assign(new EventEmitter(), { postMessage: m => sent.push(m), kill() {} });
  const session = { closed, ready: false, queue: [], port: { postMessage: m => posted.push(m) },
    close(message) { this.closed = true; this.last = message; } };
  const utility = { forks: 0, fork: () => { utility.forks++; return worker; } };
  return { session, worker, utility, posted, sent };
}

test('keystrokes typed while PowerShell starts reach it once it is ready', { skip: !win }, async t => {
  const { session, worker, utility, posted, sent } = tab();
  session.queue.push({ type: 'input', data: 'dir\r' });
  await connectTerminal(utility, session, folder(t), 90, 30);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].cols, 90);
  assert.equal(sent[0].rows, 30);
  worker.emit('message', { type: 'ready' });
  assert.equal(session.ready, true);
  assert.deepEqual(sent.slice(1), [{ type: 'input', data: 'dir\r' }]);
  assert.deepEqual(session.queue, []);
  worker.emit('message', { type: 'data', data: 'PS> ' });
  assert.deepEqual(posted, [{ type: 'data', data: 'PS> ' }]);
  worker.emit('message', { type: 'exit', code: 7 });
  assert.deepEqual(session.last, { type: 'exit', code: 7 });
});

test('a folder removed after the check is reported as such, not as an exit code', { skip: !win }, async t => {
  const { session, worker, utility } = tab();
  await connectTerminal(utility, session, folder(t), 80, 24);
  worker.emit('message', { type: 'exit', code: 0x43504400 });
  assert.equal(session.last.type, 'error');
  assert.match(session.last.error, /项目目录不存在/);
});

test('a tab closed before the folder check finished never starts PowerShell', { skip: !win }, async t => {
  const { session, utility } = tab(true);
  await connectTerminal(utility, session, folder(t), 80, 24);
  assert.equal(utility.forks, 0);
});
