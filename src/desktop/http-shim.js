// The desktop client has no HTTP server: the window's requests reach the kernel as messages (see electron/main.js),
// and the console's route code, written for node:http, gets these stand-ins for a request and a response. A response
// is a Writable, so that code which pipes into it or writes server-sent events works unchanged.

import { Readable, Writable } from 'node:stream';

export function makeRequest({ method = 'GET', url = '/', headers = {}, body = null }) {
  const data = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : body);
  const req = Readable.from(data && data.length ? [data] : []);
  req.method = method;
  req.url = url;
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  if (data) req.headers['content-length'] ??= String(data.length);
  req.socket = { remoteAddress: '127.0.0.1', setNoDelay() {} };
  return req;
}

const lower = (headers) => Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), v]));

// `emit(message)`: {type: 'head', status, headers} once, then {type: 'chunk', data}, then {type: 'end'}.
export class ShimResponse extends Writable {
  constructor(emit) {
    super({ highWaterMark: 1 << 20 });
    this.emitMessage = emit;
    this.statusCode = 200;
    this.headers = {};
    this.headersSent = false;
    this.socket = { setNoDelay() {} };
  }

  setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; }
  getHeader(name) { return this.headers[name.toLowerCase()]; }
  removeHeader(name) { delete this.headers[name.toLowerCase()]; }

  writeHead(status, headers = {}) {
    if (this.headersSent) return this;
    this.statusCode = status;
    Object.assign(this.headers, lower(headers));
    this.headersSent = true;
    this.emitMessage({ type: 'head', status, headers: this.headers });
    return this;
  }

  _write(chunk, encoding, done) {
    if (!this.headersSent) this.writeHead(this.statusCode);
    this.emitMessage({ type: 'chunk', data: typeof chunk === 'string' ? Buffer.from(chunk, encoding) : chunk });
    done();
  }

  _final(done) {
    if (!this.headersSent) this.writeHead(this.statusCode);
    this.emitMessage({ type: 'end' });
    done();
  }
}

// A request answered in this process, its whole body collected: {status, headers, body (Buffer)}.
export function callHandler(handler, request, { timeout = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let head = null;
    const timer = timeout ? setTimeout(() => { res.destroy(); reject(new Error('the session did not answer')); }, timeout) : null;
    const res = new ShimResponse((m) => {
      if (m.type === 'head') head = m;
      else if (m.type === 'chunk') chunks.push(Buffer.from(m.data));
      else if (m.type === 'end') {
        clearTimeout(timer);
        resolve({ status: head?.status ?? 200, headers: head?.headers ?? {}, body: Buffer.concat(chunks) });
      }
    });
    try {
      const out = handler(makeRequest(request), res);
      if (out && typeof out.catch === 'function') out.catch((e) => { clearTimeout(timer); reject(e); });
    } catch (e) { clearTimeout(timer); reject(e); }
  });
}
