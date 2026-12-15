import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { onDisk } from '../src/utils/on-disk.js';

const DIRECTORY_GONE = '项目目录不存在或无法访问，请重新选择。';
// The exit code of the start-up command when the folder vanished after it was checked
// (ASCII "CPD"; a user's own `exit` is very unlikely to pick it).
const NO_DIRECTORY = 0x43504400;
// PowerShell 5 may fall back to System32 for directories containing e.g. [abc].
// Treat the path as data, set both working directories, and fail closed if it disappeared.
// It runs after the user's $PROFILE, as in VS Code, so a profile's own `cd` does not win.
const init = `try { Set-Location -LiteralPath $env:CPD_TERMINAL_CWD -ErrorAction Stop; [Environment]::CurrentDirectory = $PWD.Path } catch { exit ${NO_DIRECTORY} } finally { Remove-Item Env:CPD_TERMINAL_CWD }`;

export async function openProjectTerminal(cwd, launch) {
  if (process.platform !== 'win32') throw new Error('此版本仅支持 Windows 终端。');
  const local = p => typeof p === 'string' && /^[a-z]:[\\/]/i.test(p) && !/[\0\r\n]/.test(p);
  if (!local(cwd)) throw new Error('请先选择本机的项目目录。');
  const dir = await realpath(cwd).catch(() => null);
  if (!local(dir) || !(await stat(dir).catch(() => null))?.isDirectory()) throw new Error(DIRECTORY_GONE);
  const bin = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0');
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Claude Pro' };
  for (const key of Object.keys(env)) {
    if (/^(?:ELECTRON_|NODE_OPTIONS$|CLAUDE_PRO(?:_|$)|CPD_|ANTHROPIC_API_KEY$|OPENAI_API_KEY$|TENCENT(?:CLOUD)?_SECRET_)/i.test(key)) delete env[key];
  }
  env.CPD_TERMINAL_CWD = dir;
  try {
    return await launch(path.join(bin, 'powershell.exe'), ['-NoLogo', '-NoExit', '-Command', init], { cwd: bin, env });
  } catch {
    throw new Error('无法启动 PowerShell，请检查目录权限和 Windows PowerShell 是否可用。');
  }
}

// A separate utility process holds both the native module and its I/O worker. The tab's port
// is already receiving (main.js): its early keystrokes wait in session.queue until the PTY is up.
export function connectTerminal(utilityProcess, session, cwd, cols, rows) {
  return openProjectTerminal(cwd, (file, args, { cwd: bin, env }) => {
    if (session.closed) return;
    const worker = utilityProcess.fork(onDisk(new URL('./terminal-pty.cjs', import.meta.url)), [], {
      serviceName: 'Claude Pro Terminal', cwd: bin, env, stdio: 'ignore',
    });
    session.worker = worker;
    worker.on('message', message => {
      if (session.closed) return;
      if (message.type === 'ready') {
        session.ready = true;
        for (const data of session.queue.splice(0)) worker.postMessage(data);
      } else if (message.type === 'data') session.port.postMessage(message);
      else if (message.type === 'exit' && message.code === NO_DIRECTORY) session.close({ type: 'error', error: DIRECTORY_GONE });
      else session.close(message);
    });
    worker.once('exit', () => session.close({ type: 'error', error: '终端进程意外退出，请重新打开。' }));
    worker.postMessage({ file, args, env, cols, rows });
  });
}
