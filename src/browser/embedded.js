// One utility-process port for all Browser sessions. Cdp owns request ids, timeouts and
// flattened target sessions; the channel only distinguishes its sockets (including reconnects).
import { randomUUID } from 'node:crypto';

let port = null;
const sockets = new Map();

function receive({ data }) {
  if (data?.type !== 'browser-response' && data?.type !== 'browser-closed') return;
  const ws = sockets.get(data.channel);
  if (!ws) return; // late reply to a previous connection
  if (data.type === 'browser-closed') {
    sockets.delete(data.channel);
    ws.onclose();
  } else {
    ws.onmessage({ data: JSON.stringify(data.message) });
  }
}

// Installed before the desktop console starts. Ordinary Node processes have no port.
export function setEmbeddedBrowserPort(parentPort) {
  if (port === parentPort) return;
  port?.off('message', receive);
  for (const ws of sockets.values()) {
    ws.close();
    ws.onclose();
  }
  port = parentPort;
  port?.on('message', receive);
}

export const hasEmbeddedBrowser = () => Boolean(port);

export function embeddedSocket(scope) {
  if (!port) throw new Error('the built-in browser is unavailable: no desktop connection');
  const channel = randomUUID();
  const ws = {
    send(text) {
      if (!sockets.has(channel)) throw new Error('the built-in browser connection is closed');
      port.postMessage({ type: 'browser-command', channel, scope, message: JSON.parse(text) });
    },
    close() {
      if (sockets.delete(channel)) port.postMessage({ type: 'browser-disconnect', channel });
    },
  };
  sockets.set(channel, ws);
  return ws;
}
