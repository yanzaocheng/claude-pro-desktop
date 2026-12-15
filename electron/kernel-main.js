// The kernel process (an Electron utility process, started by main.js): the agent, its sessions, tools and model
// requests, and the console's API. The window's requests arrive as messages, answered with the response's head, its
// chunks and its end; nothing listens on a port. CLAUDE_PRO_CONFIG_DIR and CLAUDE_PRO_DESKTOP are set by main.js
// before anything here is imported.

import { makeRequest, ShimResponse } from '../src/desktop/http-shim.js';
import { startConsole } from '../src/desktop/console.js';
import { createUpdateGate } from './kernel-update.js';
import { stopBroker } from '../src/browser/broker.js';
import { setEmbeddedBrowserPort } from '../src/browser/embedded.js';

const port = process.parentPort;
setEmbeddedBrowserPort(port);
const updates = createUpdateGate((message) => port.postMessage(message));
let host = null; // refuse an update during startup, rather than acquiring a lock after a timeout
const open = new Map(); // request id -> its response, until it ends or the window gives it up

const post = (message) => {
  try { port.postMessage(message); } catch { /* the main process is going away */ }
};

const consolePromise = startConsole({
  // the sessions are handed over (web/host.js), then main.js starts a new kernel process
  restartProcess: () => {
    post({ type: 'restart' });
    setTimeout(() => process.exit(0), 200);
  },
});

consolePromise.then((api) => {
  host = api.host;
  post({ type: 'ready' });
}, (e) => {
  post({ type: 'fatal', message: String(e?.stack || e) });
  setTimeout(() => process.exit(1), 100);
});

port.on('message', async (event) => {
  const m = event.data;
  if (m?.type === 'update-lock') return updates.lock(m.id, host);
  if (m?.type === 'update-unlock') return updates.unlock(m.id);
  if (m?.type === 'abort') {
    const res = open.get(m.id);
    open.delete(m.id);
    res?.destroy();
    return;
  }
  if (m?.type === 'shutdown') {
    // the conversations are on disk already; what is still buffered is written before the process ends
    try {
      const { host } = await consolePromise;
      await Promise.race([
        Promise.allSettled([...host.sessions].flatMap((s) => [s.runtime?.trace?.flush(), s.store?.flush()])),
        new Promise((r) => setTimeout(r, 1000)),
      ]);
    } catch { /* ending anyway */ }
    // What this process started ends with it (Electron keeps its children in a job), except the browser broker,
    // which is detached to outlive restarts. For an update it goes: the installer replaces the program it runs as;
    // otherwise it stays, keeping the user's browser connected for next time.
    if (m.update) await stopBroker().catch(() => {});
    process.exit(0);
    return;
  }
  if (m?.type !== 'request') return;
  const { id } = m;
  const res = new ShimResponse((out) => {
    if (out.type === 'end') open.delete(id);
    post({ ...out, id });
  });
  res.on('close', () => open.delete(id));
  open.set(id, res);
  try {
    await updates.request(m, res, async () => {
      const { handle } = await consolePromise;
      await handle(makeRequest({ method: m.method, url: m.url, headers: m.headers, body: m.body ? Buffer.from(m.body) : null }), res);
    });
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: e?.message || String(e) }));
    } else res.end();
  }
});
