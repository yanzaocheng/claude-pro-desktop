// The console's API in the desktop client's kernel process: what web/server.js serves over HTTP, here answered for
// the window's requests, which electron/main.js passes as messages (no port is opened). The sessions run in this
// process (web/host.js), and their live views are reached in it too (see PeerNode in remote/peers.js).
//
// Left out of server.js: the log-in (only the window reaches this), 远程访问 and the tunnel, the terminals, the
// hand-over to a console of newer code (the app's own update replaces the whole process instead).

import { VERSION } from '../config.js';
import { machineName, localPeer } from '../remote/peers.js';

const BODY_LIMIT = 48 * 1024 * 1024; // (a message with six pictures of 5 MB, in base64)

function readBody(req, { limit = BODY_LIMIT } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (d) => {
      size += d.length;
      if (size > limit) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); } else chunks.push(d);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve(undefined);
      try { resolve(JSON.parse(text)); } catch { reject(Object.assign(new Error('bad json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
};

// `restartProcess()`: the kernel process is to be started again (its sessions handed over to the next one).
export async function startConsole({ restartProcess = () => {} } = {}) {
  const { routes, useHost, subscribeWorkspace, notifyWorkspace } = await import('../web/api.js');
  const data = await import('../web/data.js');
  const { SessionHost } = await import('../web/host.js');
  let host = null;
  // a crash in one session must not end the others (nor the console)
  process.on('uncaughtException', (e) => host?.unexpected(e, 'uncaught exception'));
  process.on('unhandledRejection', (e) => host?.unexpected(e, 'unhandled rejection'));
  data.purgeTrash();

  async function handle(req, res) {
    let url;
    try {
      if (!req.url.startsWith('/') || req.url.startsWith('//')) throw new Error();
      url = new URL(req.url, 'app://claude-pro');
    } catch { return send(res, 400, { error: 'bad request' }); }
    try {
      if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });
      if (url.pathname === '/api/ping') {
        return send(res, 200, { ok: true, desktop: true, version: VERSION, code: VERSION, pid: process.pid, machine: machineName(), repo: null, remote: false, hosted: host ? host.size + host.launching + (host.recovering ? 1 : 0) : 0, pending: null });
      }
      if (url.pathname === '/api/desktop-drop' && req.method === 'POST') {
        const body = await readBody(req, { limit: 32 * 1024 });
        const { resolveDesktopDrop } = await import('../web/desktop-drop.js');
        return send(res, 200, { paths: await resolveDesktopDrop(body) });
      }
      // 从 claude-pro 导入: what there is (GET), and the copy of what was chosen (POST {config, sessions})
      if (url.pathname === '/api/desktop/import') {
        const imp = await import('./import.js');
        if (req.method === 'GET') return send(res, 200, imp.describePreview(imp.importPreview()) || { found: false, dir: imp.claudeProDir() });
        if (req.method === 'POST') {
          const body = await readBody(req, { limit: 4096 });
          const done = imp.importFromClaudePro({ config: body?.config !== false, sessions: body?.sessions === true });
          notifyWorkspace({ invalidate: true }); // the sidebar and the lists show what came in
          return send(res, 200, { done });
        }
      }
      // claude-pro's conversations to pick from (GET), and the import of those picked (POST {sessions: [{dir, id}]})
      if (url.pathname === '/api/desktop/import/sessions') {
        const imp = await import('./import.js');
        if (req.method === 'GET') return send(res, 200, { sessions: imp.listClaudeProSessions() });
        if (req.method === 'POST') {
          const body = await readBody(req, { limit: 512 * 1024 });
          const done = imp.importSessions(body?.sessions);
          notifyWorkspace({ invalidate: true });
          return send(res, 200, { done });
        }
      }
      // an image of a session's conversation
      const liveImage = /^\/api\/live\/([0-9a-f]{12})\/image\/(\d+)$/.exec(url.pathname);
      if (liveImage && req.method === 'GET') {
        const node = localPeer(liveImage[1]);
        let img = null;
        try { img = node?.live?.image?.(Number(liveImage[2])); } catch { /* none */ }
        if (!img) return send(res, 404, { error: 'no such image' });
        res.writeHead(200, { 'content-type': img.mediaType || 'application/octet-stream', 'cache-control': 'private, max-age=3600' });
        return res.end(img.data);
      }
      // a session's live view: its feed, attached to this response (server-sent events)
      const live = /^\/api\/live\/([0-9a-f]{12})\/events$/.exec(url.pathname);
      if (live && req.method === 'GET') {
        let node = localPeer(live[1]);
        if (!node) { try { await host?.waitForPeer(live[1]); } catch { /* gone */ } node = localPeer(live[1]); }
        if (!node?.live?.feed) return send(res, 404, { error: '这个会话已经不在运行' });
        node.live.feed.attach(res);
        res.write('retry: 2000\n\n');
        return;
      }
      // the sidebar's event stream: workspace and session changes
      if (url.pathname === '/api/workspace/events' && req.method === 'GET') {
        return subscribeWorkspace(res, { opened: () => {}, closed: () => {} });
      }
      for (const [method, pattern, handler] of routes) {
        if (method !== req.method) continue;
        const m = pattern.exec(url.pathname);
        if (!m) continue;
        const body = method === 'GET' || method === 'DELETE' ? undefined : await readBody(req);
        const result = await handler(req, m.slice(1).map(decodeURIComponent), body, url);
        if (result?.raw) {
          const { type, data: payload, name, headers } = result.raw;
          res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', ...(name ? { 'content-disposition': `attachment; filename="${encodeURIComponent(name)}"` } : {}), ...headers });
          return res.end(payload);
        }
        return send(res, 200, result ?? {});
      }
      return send(res, 404, { error: `${req.method} ${url.pathname} is not part of the console` });
    } catch (e) {
      if (res.headersSent) { try { res.end(); } catch { /* gone */ } return; }
      return send(res, e.status || 500, { ...(e.data && typeof e.data === 'object' ? e.data : {}), error: e.message || String(e) });
    }
  }

  host = new SessionHost({ restartProcess });
  useHost(host);
  host.recover().catch((e) => host.log(e, 'recover'));
  return { handle, host };
}
