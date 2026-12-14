// The sessions running in the kernel process, each registered here by its PeerNode: the console finds a session's
// live view through it (its feed, its images, the page's commands) and lists the running sessions with their status.
// Nothing listens on a port: the console asks a PeerNode in this process (see web/data.js peerRequest).

import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_BODY = 2_000_000;

export const cleanName = (s) => String(s || '').replace(/[^\p{L}\p{M}\p{N}_.-]+/gu, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40) || 'agent';

// The sessions of this process, by id.
const inProcess = new Map(); // id -> PeerNode
export const localPeer = (id) => inProcess.get(id) || null;

// The sessions that are running now.
export function listPeers({ excludeId } = {}) {
  return [...inProcess.values()].filter((n) => n.id !== excludeId && n.name)
    .map((n) => ({ id: n.id, name: n.name, cwd: n.cwd, pid: process.pid, port: 0, token: n.token, startedAt: n.startedAt, inProcess: true }))
    .sort((a, b) => a.startedAt - b.startedAt);
}

// The name of this computer: CLAUDE_PRO_MACHINE_NAME, else the host name. Letters of any script, digits, _ . and -.
export function machineName(env = process.env) {
  const raw = env.CLAUDE_PRO_MACHINE_NAME || os.hostname() || 'computer';
  return String(raw).replace(/[^\p{L}\p{M}\p{N}_.-]+/gu, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 40) || 'computer';
}

export class PeerNode {
  // `id`: the id this session had before a restart, so that the pages showing it find it again.
  // getStatus(): {busy, ...}, what GET /status answers (the console lists the sessions with it). live: {feed: a
  // LiveFeed (GET /events), command(type, body): the console's commands (POST /command), image(n): the n-th image of
  // the conversation (GET /image/n)}.
  constructor({ cwd, name, id, getStatus, live = null }) {
    this.cwd = cwd;
    this.wantedName = name || null;
    this.getStatus = getStatus;
    this.live = live;
    this.id = /^[0-9a-f]{12}$/.test(id || '') ? id : crypto.randomBytes(6).toString('hex');
    this.token = crypto.randomBytes(16).toString('hex');
    this.name = null;
  }

  async start() {
    this.startedAt = Date.now();
    inProcess.set(this.id, this);
    this.setName(this.wantedName || path.basename(this.cwd) || 'agent');
    return this;
  }

  // Take `name`, or name-2, name-3... when another live session has it. Returns the name taken.
  setName(name) {
    const base = cleanName(name);
    const taken = new Set(listPeers({ excludeId: this.id }).map((p) => p.name.toLowerCase()));
    let n = base;
    for (let i = 2; taken.has(n.toLowerCase()); i++) n = `${base}-${i}`;
    this.name = n;
    return n;
  }

  peers() { return listPeers({ excludeId: this.id }); }

  close() {
    // (a session started again under the same id, a /cd, may have taken the entry already)
    if (inProcess.get(this.id) === this) inProcess.delete(this.id);
  }

  // A request of the console (web/data.js peerRequest, with desktop/http-shim.js's request and response).
  handle(req, res) {
    const reply = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== `Bearer ${this.token}`) return reply(401, { error: 'bad token' });
    if (req.method === 'GET' && req.url === '/status') {
      let status = {};
      try { status = this.getStatus?.() || {}; } catch { /* nothing to say */ }
      return reply(200, { ...status, busy: Boolean(status.busy) });
    }
    if (req.method === 'GET' && req.url === '/events' && this.live?.feed) {
      this.live.feed.attach(res);
      return;
    }
    const image = /^\/image\/(\d+)$/.exec(req.url || '');
    if (req.method === 'GET' && image && this.live?.image) {
      let img = null;
      try { img = this.live.image(Number(image[1])); } catch { /* none */ }
      if (!img) return reply(404, { error: 'no such image' });
      res.writeHead(200, { 'content-type': img.mediaType, 'cache-control': 'private, max-age=3600' });
      res.end(img.data);
      return;
    }
    if (req.method === 'POST' && req.url === '/command' && this.live?.command) {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (d) => { body += d; if (body.length > 16 * MAX_BODY) req.destroy(); });
      req.on('end', async () => {
        let cmd;
        try { cmd = JSON.parse(body); } catch { return reply(400, { ok: false, error: 'bad json' }); }
        try {
          const result = await this.live.command(String(cmd?.type || ''), cmd?.body && typeof cmd.body === 'object' ? cmd.body : {});
          reply(200, { ...(result || {}), ok: true });
        } catch (e) {
          reply(200, { ok: false, error: e?.message || String(e) });
        }
      });
      return;
    }
    return reply(404, { error: 'not found' });
  }
}
