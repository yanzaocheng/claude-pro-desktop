import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openProjectTerminal } from '../electron/project-terminal.js';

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
    assert.deepEqual(args.slice(0, -1), ['-NoLogo', '-NoProfile', '-NoExit', '-Command']);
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
