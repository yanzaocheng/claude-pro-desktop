// Run from disk: node-pty needs a native module, ConPTY and a worker script beside it.
const parent = process.parentPort;
const cols = n => Number.isInteger(n) ? Math.max(2, Math.min(1000, n)) : 80;
const rows = n => Number.isInteger(n) ? Math.max(1, Math.min(500, n)) : 24;
const fail = () => parent.postMessage({ type: 'error', error: '无法运行 PowerShell，请检查终端组件和项目目录。' });

parent.once('message', ({ data: spec }) => {
  let proc;
  try {
    proc = require('@lydell/node-pty').spawn(spec.file, spec.args, {
      cwd: process.cwd(), env: spec.env, cols: cols(spec.cols), rows: rows(spec.rows), useConptyDll: true,
    });
  } catch { fail(); return; }

  // Don't let a noisy command build up unbounded IPC and xterm write queues.
  let pending = 0, paused = false;
  proc.onData(data => {
    pending += data.length;
    if (!paused && pending >= 256 * 1024) { proc.pause(); paused = true; }
    parent.postMessage({ type: 'data', data });
  });
  proc.on('error', fail);
  // node-pty reports a failed CreateProcess as an exit, before the shell ever got a PID.
  proc.onExit(({ exitCode }) => {
    if (proc.pid) parent.postMessage({ type: 'exit', code: exitCode });
    else fail();
  });
  parent.on('message', ({ data: msg }) => {
    try {
      if (msg.type === 'input' && typeof msg.data === 'string' && msg.data.length <= 65536) proc.write(msg.data);
      if (msg.type === 'resize') proc.resize(cols(msg.cols), rows(msg.rows));
      if (msg.type === 'ack' && Number.isInteger(msg.length) && msg.length > 0 && msg.length <= pending) {
        pending -= msg.length;
        if (paused && pending < 64 * 1024) { proc.resume(); paused = false; }
      }
    } catch { /* the shell may have exited before the last resize or keystroke */ }
  });
  parent.postMessage({ type: 'ready' });
});
