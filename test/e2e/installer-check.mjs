// The installer's "is the app still running" check (build/installer.nsh), compiled with electron-builder's own makensis
// and NSIS templates into a small test program, then run against a fake installation folder in .test-data. Nothing is
// installed: no registry, shortcut or real Claude Pro folder is touched. The fake app is a copy of node.exe named like
// the app, so it has the app's process name and a path inside the fake folder.
//
//   node test/e2e/installer-check.mjs          (needs the NSIS toolset electron-builder downloads on `npm run dist`)
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

if (process.platform !== 'win32') process.exit(0);
const root = path.resolve(import.meta.dirname, '../..');
const cache = path.join(process.env.LOCALAPPDATA, 'electron-builder', 'Cache', 'nsis');
const pick = (re) => fs.existsSync(cache) && fs.readdirSync(cache).filter((d) => re.test(d)).sort().map((d) => path.join(cache, d)).at(-1);
const nsis = pick(/^nsis-3\./), resources = pick(/^nsis-resources-/);
if (!nsis || !resources) {
  console.log('SKIP installer check: run `npm run dist` once so electron-builder downloads NSIS');
  process.exit(0);
}
const templates = path.join(root, 'node_modules', 'app-builder-lib', 'templates', 'nsis', 'include');
fs.mkdirSync(path.join(root, '.test-data'), { recursive: true });
const work = fs.mkdtempSync(path.join(root, '.test-data', 'installer-check-'));

// What electron-builder's generated header provides before build/installer.nsh, and the strings the stock check shows.
const script = (custom) => `Unicode true
RequestExecutionLevel user
SilentInstall silent
OutFile "check.exe"
!addincludedir "${templates}"
!addplugindir /x86-unicode "${path.join(resources, 'plugins', 'x86-unicode')}"
!addplugindir /x86-unicode "${path.join(nsis, 'Plugins', 'x86-unicode')}"
!include "StdUtils.nsh"
!include "LogicLib.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"
LoadLanguageFile "\${NSISDIR}\\Contrib\\Language files\\English.nlf"
!macro _isUpdated _a _b _t _f
  \${StdUtils.TestParameter} $R9 "updated"
  StrCmp "$R9" "true" \`\${_t}\` \`\${_f}\`
!macroend
!define isUpdated \`"" isUpdated ""\`
!define APP_EXECUTABLE_FILENAME "Claude Pro.exe"
!define PRODUCT_NAME "Claude Pro"
LangString appRunning \${LANG_ENGLISH} "running"
LangString appClosing \${LANG_ENGLISH} "closing"
LangString appCannotBeClosed \${LANG_ENGLISH} "cannot be closed"
${custom ? `!include "${path.join(root, 'build', 'installer.nsh')}"` : ''}
!include "allowOnlyOneInstallerInstance.nsh"
Section
  ReadEnvStr $INSTDIR CPD_TEST_INSTDIR
  !insertmacro CHECK_APP_RUNNING
  FileOpen $0 "$EXEDIR\\done.txt" w
  FileClose $0
SectionEnd
`;

function compile(name, custom) {
  const dir = path.join(work, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'check.nsi'), script(custom));
  // -WX as electron-builder does: a warning in installer.nsh fails the real build too
  try {
    execFileSync(path.join(nsis, 'Bin', 'makensis.exe'), ['-WX', '-INPUTCHARSET', 'UTF8', '-V2', 'check.nsi'],
      { cwd: dir, env: { ...process.env, NSISDIR: nsis }, stdio: 'pipe' });
  } catch (e) {
    throw new Error(`makensis (${name}): ${e.stdout}${e.stderr}`);
  }
  return path.join(dir, 'check.exe');
}

// A fake installation: a folder with "Claude Pro.exe" (node.exe) that runs for `ms` (Infinity: until stopped).
let seq = 0;
function install(label) {
  const dir = path.join(work, `${++seq} ${label}`);
  fs.mkdirSync(dir);
  fs.copyFileSync(process.execPath, path.join(dir, 'Claude Pro.exe'));
  return dir;
}
const apps = [];
function runApp(dir, ms) {
  const child = spawn(path.join(dir, 'Claude Pro.exe'), ['-e', Number.isFinite(ms) ? `setTimeout(() => {}, ${ms})` : 'setInterval(() => {}, 1e9)'],
    { stdio: 'ignore', windowsHide: true });
  child.ended = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  apps.push(child);
  return new Promise((resolve) => child.once('spawn', () => resolve(child)));
}

async function check(exe, dir, { updated = true } = {}) {
  const done = path.join(path.dirname(exe), 'done.txt');
  fs.rmSync(done, { force: true });
  const start = Date.now();
  const child = spawn(exe, ['/S', ...(updated ? ['--updated'] : [])], { env: { ...process.env, CPD_TEST_INSTDIR: dir }, stdio: 'ignore' });
  const timer = setTimeout(() => child.kill(), 40000);
  await new Promise((resolve) => child.once('exit', resolve));
  clearTimeout(timer);
  assert.ok(fs.existsSync(done), 'the check let the install go on');
  return Date.now() - start;
}

try {
  const fast = compile('custom', true), stock = compile('stock', false);
  const s = (ms) => `${(ms / 1000).toFixed(1)} s`;
  const results = { push: ([what, time]) => console.log(`  ${what.padEnd(16, '　')} ${time}`) };

  // a folder with an apostrophe, spaces and Chinese: the stock check quotes it into PowerShell code, this one does not
  const odd = install("示例 'x' 目录");
  results.push(['更新，程序已退出', s(await check(fast, odd))]);

  // the app quits a moment after starting the installer, as electron-updater does
  let app = await runApp(odd, 700);
  let ms = await check(fast, odd);
  assert.deepEqual(await app.ended, { code: 0, signal: null }, 'it waited for the app to end by itself');
  assert.ok(ms >= 600 && ms < 2000, `waited for the app, not longer: ${ms} ms`);
  results.push(['更新，程序 0.7 秒后自己退出', s(ms)]);

  // a helper that never ends (the browser broker, a REPL with a timer): stopped after the 2 s wait
  app = await runApp(odd, Infinity);
  ms = await check(fast, odd);
  assert.notEqual((await app.ended).code, 0, 'the helper was stopped');
  assert.ok(ms < 4000, `${ms} ms`);
  results.push(['更新，残留辅助进程', s(ms)]);

  // the same program name in another folder is not ours to stop
  const other = install('other');
  const elsewhere = await runApp(other, Infinity);
  ms = await check(fast, odd);
  assert.equal(elsewhere.exitCode, null, 'a process outside the installation folder kept running');
  elsewhere.kill();
  results.push(['更新，其他目录同名程序不受影响', s(ms)]);

  // not an update (a manual install or uninstall): electron-builder's own check, unchanged
  const plain = install('plain');
  results.push(['手动安装（原有检查）', s(await check(fast, plain, { updated: false }))]);

  // electron-builder's stock check, for comparison. With a single process left it lets the install go on with it
  // still running: in Windows PowerShell 5.1 one CimInstance has no .Count, so `(...).Count -gt 0` is false.
  results.push(['原来：更新，程序已退出', s(await check(stock, plain))]);
  app = await runApp(plain, Infinity);
  ms = await check(stock, plain);
  const missed = app.exitCode === null && app.signalCode === null;
  results.push(['原来：更新，残留辅助进程', `${s(ms)}${missed ? '（没发现它，残留进程仍在运行）' : ''}`]);

  console.log('PASS installer check: fast path waits for the app, stops leftovers in its folder only, stock check otherwise');
} finally {
  // A fake app's copy of node.exe can stay locked for a while after it ended (an antivirus scanning a program it just
  // saw run): the folder is in .test-data, so give up after a while rather than hold the test.
  for (const app of apps) if (app.exitCode === null && app.signalCode === null) { app.kill(); await app.ended; }
  const removed = fs.promises.rm(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }).then(() => true, () => false);
  if (!(await Promise.race([removed, new Promise((resolve) => setTimeout(resolve, 15000, false))]))) console.log(`(left ${work})`);
  process.exit(process.exitCode || 0);
}
