import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { onDisk } from '../src/utils/on-disk.js';

// PowerShell 5 may fall back to System32 for directories containing e.g. [abc].
// Treat the path as data, set both working directories, and fail closed if it disappeared.
const init = 'try { Set-Location -LiteralPath $env:CPD_TERMINAL_CWD -ErrorAction Stop; [Environment]::CurrentDirectory = $PWD.Path } catch { exit 1 } finally { Remove-Item Env:CPD_TERMINAL_CWD }';

export async function openProjectTerminal(cwd, launch) {
  if (process.platform !== 'win32') throw new Error('此版本仅支持 Windows 终端。');
  const local = p => typeof p === 'string' && /^[a-z]:[\\/]/i.test(p) && !/[\0\r\n]/.test(p);
  if (!local(cwd)) throw new Error('请先选择本机的项目目录。');
  const dir = await realpath(cwd).catch(() => null);
  if (!local(dir) || !(await stat(dir).catch(() => null))?.isDirectory()) {
    throw new Error('项目目录不存在或无法访问，请重新选择。');
  }
  const bin = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0');
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Claude Pro' };
  for (const key of Object.keys(env)) {
    if (/^(?:ELECTRON_|NODE_OPTIONS$|CLAUDE_PRO(?:_|$)|CPD_|ANTHROPIC_API_KEY$|OPENAI_API_KEY$|TENCENT(?:CLOUD)?_SECRET_)/i.test(key)) delete env[key];
  }
  env.CPD_TERMINAL_CWD = dir;
  try {
    return await launch(path.join(bin, 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NoExit', '-Command', init], { cwd: bin, env });
  } catch {
    throw new Error('无法启动 PowerShell，请检查目录权限和 Windows PowerShell 是否可用。');
  }
}

// A separate utility process contains both the native module and its I/O worker.
// Drain input queued on this tab's port only after the PTY is listening.
export function connectTerminal(utilityProcess, session, cwd, cols, rows) {
  return openProjectTerminal(cwd, (file, args, { cwd: bin, env }) => {
    if (session.closed) return;
    const worker = utilityProcess.fork(onDisk(new URL('./terminal-pty.cjs', import.meta.url)), [], {
      serviceName: 'Claude Pro Terminal', cwd: bin, env, stdio: 'ignore',
    });
    session.worker = worker;
    session.port.on('message', ({ data }) => worker.postMessage(data));
    worker.on('message', message => {
      if (session.closed) return;
      if (message.type === 'ready') session.port.start();
      else if (message.type === 'data') session.port.postMessage(message);
      else session.close(message);
    });
    worker.once('exit', () => session.close({ type: 'error', error: '终端进程意外退出，请重新打开。' }));
    worker.postMessage({ file, args, env, cols, rows });
  });
}
