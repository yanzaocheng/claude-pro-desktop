// Only fixed reasons cross the update IPC boundary. In particular, liveStatus(), backgroundWork()
// and errors can contain paths, commands, questions or parts of the conversation.
const BUSY = '还有任务正在执行，请等任务结束后再更新。';
const SAVING = '无法确认会话已保存，本次更新已取消。';
const TIMEOUT = '检查或保存会话超时，请稍后重试。';

function busyReason(host) {
  if (!host || host.launching || host.recovering) return '内核正在启动或恢复会话，请稍后重试。';
  if (host.restarting || host.checking || host.requests.size || (host.source && host.source.key !== host.failed)) {
    return '内核正在准备重启，请稍后重试。';
  }
  for (const s of host.sessions) {
    // SessionHost.launch can finish as soon as runtime exists, before resume() has read the
    // transcript. Non-driven SessionKernel.begin installs loginTimer only after resume().
    if (s.exiting || s.restartRequest || !s.runtime || (!s.driven && !s.loginTimer)) return '会话正在启动、恢复或关闭，请稍后重试。';
    const { agent, mcp } = s.runtime;
    const task = agent.task || agent.lastTask;
    if (s.dialogs.length || task?.phase === 'waiting_user') return '还有会话在等待输入，请先回答或取消对话框。';
    if (s.queue.length) return '还有消息正在排队，请等处理完毕后再更新。';
    // working() covers claimed turns, running work and background agents, but *not* shells.
    // lastTask survives a turn; a finished task, an open feed or an idle tool process isn't work.
    if (s.working() || agent.task || agent.notifications.length || s.rateWait || s.open.text || s.open.thinking ||
        s.pendingToolBlocks.size || s.active.some((t) => t.status === 'running') ||
        (task?.phase === 'waiting_agent' && !task.signal?.aborted)) return BUSY;
    if (s.runningShells()) return '还有后台命令在运行，请等它们结束后再更新。';
    for (const client of mcp.clients.values()) {
      if (client.status === 'connecting' || client.reviving || client.transport?.pending?.size) return BUSY;
    }
  }
  return null;
}

// Some lookups take a POST body. All other writes (including imports, file edits and Git)
// count until the handler settles, even if the page has already closed its response.
function changesState({ method = 'GET', url = '' }) {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false;
  const path = url.split('?', 1)[0];
  if (path === '/api/ping') return false;
  return method !== 'POST' || !/^\/api\/(?:fs\/lists|desktop-drop|live\/[0-9a-f]{12}\/(?:options|suggest|list|output))$/.test(path);
}

export function createUpdateGate(post, { timeoutMs = 5000, leaseMs = 30_000 } = {}) {
  let writes = 0;
  let current = null;

  async function request(m, res, handle) {
    if (!changesState(m)) return handle();
    if (current) {
      res.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(JSON.stringify({ error: '正在准备更新，请稍后再试。' }));
    }
    writes++;
    try { return await handle(); } finally { writes--; }
  }

  function reply(id, message) {
    try {
      post({ type: 'update-lock-result', id, ok: !message, ...(message ? { message } : {}) });
      return true;
    } catch { return false; } // the parent port went away
  }

  function unlock(id) {
    if (!current || current.id !== id) return;
    const ticket = current;
    current = null;
    clearTimeout(ticket.timer);
    ticket.cancel();
    try { ticket.host.endUpdate(false); } catch { /* endUpdate clears updating before checking for restarts */ }
  }

  async function lock(id, host) {
    if (!Number.isSafeInteger(id) || current?.id === id) return;
    if (current) return reply(id, '已有更新在准备中。');
    if (writes) return reply(id, '还有操作正在处理，请稍后再更新。');
    const deadline = Date.now() + timeoutMs;
    let ticket;
    function refuse(message) {
      if (ticket && current !== ticket) return; // cancelled, possibly followed by another attempt
      if (ticket) unlock(id);
      reply(id, message);
    }
    try {
      const reason = busyReason(host);
      if (reason) return refuse(reason);
      const stop = Promise.withResolvers();
      if (!host.beginUpdate()) return refuse(BUSY);
      // No await between admission and closing the gate. beginUpdate also guards the host's
      // own restart path and the console's launch/send routes. Never request a handover here.
      current = ticket = { id, host, cancel: stop.resolve };
      ticket.timer = setTimeout(stop.resolve, timeoutMs);
      ticket.timer.unref?.();
      const sessions = [...host.sessions].map((s) => [s, s.store]);
      const flushed = Promise.all(sessions.map(async ([s, store]) => {
        await store.flush();
        if (current === ticket) await s.runtime.trace.flush();
      }));
      const done = await Promise.race([flushed, stop.promise]);
      if (current !== ticket) return;
      if (!done || Date.now() >= deadline) return refuse(TIMEOUT);
      const again = busyReason(host);
      if (again || !host.updating || host.sessions.size !== sessions.length) return refuse(again || BUSY);
      // SessionStore.flush() can resolve after a write error. Once drained, the kernel's
      // recovery reset is synchronous. Don't release the only good copy if that write fails.
      for (const [s, store] of sessions) {
        if (!host.sessions.has(s) || s.store !== store || store.drain || !s.flushUnsavedConversation() || store.lost) return refuse(SAVING);
      }
      host.saveRoster();
      if (Date.now() >= deadline) return refuse(TIMEOUT);
      clearTimeout(ticket.timer);
      // Normally shutdown follows immediately. Don't strand the console if it never comes.
      ticket.timer = setTimeout(() => unlock(id), leaseMs);
      ticket.timer.unref?.();
      if (!reply(id)) unlock(id);
    } catch { refuse(ticket ? SAVING : '无法确认内核空闲，请稍后重试。'); }
  }

  return { request, lock, unlock };
}
