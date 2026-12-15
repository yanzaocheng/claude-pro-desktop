// Manage the desktop kernel's own live sessions only. The update gate counts
// every POST as a write; merely reading a log does not block a pending update.
import { controlShell, managedShells, viewShell } from '../../core/shells.js';
import { httpError } from '../data.js';
import { getHost, notifyWorkspace } from './ctx.js';

function localSessions() {
  return [...(getHost()?.sessions || [])].filter(s => !s.exiting && s.owner && s.store?.id && s.peers?.id);
}

function findSession(peerId) {
  const session = localSessions().find(s => s.peers.id === peerId);
  if (!session) throw httpError(404, '原会话已关闭，请重新打开会话。');
  return session;
}

const metadata = s => ({ peerId: s.peers.id, sessionTitle: s.sessionLabel() || s.peerLabel() });
function list(session, runningOnly = false) {
  const records = managedShells(session.owner, session.store.id);
  const active = runningOnly ? records.filter(r => r.status === 'running') : records;
  if (!active.length) return [];
  const meta = metadata(session);
  return active.map(r => ({ ...r, ...meta }));
}

export const shellRoutes = [
  ['GET', /^\/api\/background-shells$/, () => ({ shells: localSessions().flatMap(s => list(s, true)) })],
  ['GET', /^\/api\/live\/([0-9a-f]{12})\/shells$/, (_req, [peerId]) => ({ shells: list(findSession(peerId)) })],
  ['GET', /^\/api\/live\/([0-9a-f]{12})\/shells\/([a-f0-9-]{36})$/, async (_req, [peerId, uid], _body, url) => {
    const session = findSession(peerId);
    const cursor = url.searchParams.get('offset');
    if (cursor !== null && (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) throw httpError(400, '无效的日志位置。');
    const meta = metadata(session);
    const result = await viewShell(uid, session.owner, session.store.id, cursor === null ? null : Number(cursor));
    return { ...result, shell: { ...result.shell, ...meta } };
  }],
  ['POST', /^\/api\/live\/([0-9a-f]{12})\/shells\/([a-f0-9-]{36})\/(start|stop|restart)$/, async (_req, [peerId, uid, action], body) => {
    if (body != null && (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)) throw httpError(400, '只能控制已记录的后台命令。');
    const s = findSession(peerId), host = getHost(), owner = s.owner, sessionId = s.store.id;
    const current = () => host === getHost() && !host.updating && !host.restarting && !s.exiting && host.sessions.has(s) &&
      s.owner === owner && s.store?.id === sessionId && s.peers?.id === peerId;
    const meta = metadata(s);
    const shell = await controlShell(uid, owner, sessionId, action, s.config, current);
    if (current()) s.changed();
    notifyWorkspace();
    return { shell: { ...shell, ...meta } };
  }],
];
