// A live row opens a command directly. History and the updater share the same list → detail dialog.
import { $, $$, api, esc, fail, fmtTime } from "./util.js";
import { modal } from "./dialogs.js";

const STATUS = { running: "运行中", killed: "已停止", completed: "已完成", failed: "失败" };
const ACTION = { stop: "停止", start: "重新启动", restart: "重启" };
const shellsPath = (peerId) => `/api/live/${encodeURIComponent(peerId)}/shells`;

function badge(s) {
  const state = s.status === "completed" && s.exitCode ? "failed" : s.status;
  const tone = state === "running" ? "ok" : state === "failed" ? "off" : "";
  return `<span class="pill ${tone}">${esc(STATUS[state] || state)}</span>`;
}

function actions(s) {
  const replay = s.restartable && s.command;
  if (s.status === "running") return replay ? ["stop", "restart"] : ["stop"];
  return replay ? ["start"] : [];
}

function confirmReplay(s, action) {
  return window.confirm(`确认${ACTION[action]}？将重新执行完整命令（包括 build 等所有步骤）。\n\n工作目录：${s.cwd}\n原始命令：\n${s.command}`);
}

export function openBackgroundShells(peerId, uid) {
  if ($(".shell-modal")) return;
  const all = peerId == null;
  let timer;
  const dialog = modal({
    title: uid != null ? "后台命令" : all ? "管理后台命令" : "项目服务",
    onClose() {
      clearTimeout(timer);
      window.removeEventListener("hashchange", dialog.close);
      window.removeEventListener("pagehide", dialog.close);
    },
  });
  window.addEventListener("hashchange", dialog.close);
  window.addEventListener("pagehide", dialog.close);
  dialog.el.classList.add("shell-modal");
  $("[data-close]", dialog.el).focus();
  const body = $(".modal-body", dialog.el);
  if (uid != null) showDetail(peerId, uid);
  else showList();

  // Only the visible pane polls. Replacing it also invalidates any response still in flight.
  function showList() {
    clearTimeout(timer);
    body.innerHTML = `<div class="shell-list">
      <div class="muted">${all ? "所有会话中正在运行的命令。停止后，请手动重试「重启更新」。" : "本会话启动的项目服务。点击查看日志或重新启动。"}</div>
      <div class="shell-rows">正在读取…</div><div class="modal-error" role="status"></div>
    </div>`;
    const rows = $(".shell-rows", body), error = $(".modal-error", body);
    rows.addEventListener("click", (e) => {
      const row = e.target.closest("[data-shell-uid]");
      if (row) showDetail(row.dataset.peerId, row.dataset.shellUid);
    });
    let shown;
    async function refresh() {
      try {
        const { shells } = await api(all ? "/api/background-shells" : shellsPath(peerId));
        if (!rows.isConnected) return;
        error.textContent = "";
        const html = shells.map((s) => `<button type="button" data-peer-id="${esc(s.peerId)}" data-shell-uid="${esc(s.uid)}">
          <span><strong>${esc(s.label)}</strong><span class="muted">${all ? `会话：${esc(s.sessionTitle || s.peerId)} · ` : ""}${fmtTime(s.startedAt)}</span></span>
          ${badge(s)}</button>`).join("") || (all ? "没有运行中的后台命令" : "暂无项目服务");
        if (html !== shown) { rows.innerHTML = html; shown = html; }
      } catch (e) {
        if (!rows.isConnected) return;
        if (!shown) rows.textContent = "";
        error.textContent = e.message;
      }
      timer = setTimeout(refresh, 3000);
    }
    refresh();
  }

  function showDetail(peer, run) {
    clearTimeout(timer);
    body.innerHTML = `<div class="shell-detail">
      ${uid == null ? '<button type="button" class="button small secondary" data-shell-back>返回列表</button>' : ""}
      <div class="shell-info">正在读取…</div>
      <div class="modal-error" role="status"></div>
      <div class="muted" data-truncated hidden>较早的输出已截断</div>
      <pre class="shell-log" tabindex="0" aria-label="命令输出"></pre>
    </div>`;
    const detail = $(".shell-detail", body), info = $(".shell-info", detail), log = $(".shell-log", detail);
    const error = $(".modal-error", detail), truncated = $("[data-truncated]", detail);
    const path = () => `${shellsPath(peer)}/${encodeURIComponent(run)}`;
    let shell, shown, offset, reading, busy = false;
    $("[data-shell-back]", detail)?.addEventListener("click", showList);
    info.addEventListener("click", (e) => {
      const button = e.target.closest("[data-shell-action]");
      if (button && e.isTrusted && !button.disabled) act(button.dataset.shellAction);
    });

    function syncButtons() {
      for (const b of $$("button", detail)) b.disabled = busy || (!!error.textContent && b.hasAttribute("data-shell-action"));
    }

    function render(s) {
      shell = s;
      if (String(s.uid) !== run) {
        run = String(s.uid);
        offset = undefined;
        log.textContent = "";
        truncated.hidden = true;
      }
      const html = `<strong class="shell-label">${esc(s.label)}</strong>
      <div class="actions">${badge(s)}
        ${s.exitCode != null ? `<span>退出码 ${esc(s.exitCode)}</span>` : ""}
        ${actions(s).map((a) => `<button type="button" class="button small ${a === "stop" ? "danger" : "secondary"}" data-shell-action="${a}">${ACTION[a]}</button>`).join("")}
      </div>
      <div class="muted">会话：${esc(s.sessionTitle || peer)} · ${fmtTime(s.startedAt)}</div>
      <div class="shell-source mono"><div>工作目录：${esc(s.cwd)}</div><div>${esc(s.command)}</div></div>
      ${s.restartable ? "" : '<div class="muted">此命令无法安全重放，不支持重新启动。</div>'}`;
      if (html !== shown) { info.innerHTML = html; shown = html; }
      syncButtons();
    }

    function output(data) {
      // Append text nodes, not a fresh copy of the whole log. Even a server reset can wait for a selection.
      const selection = window.getSelection();
      const selecting = !selection.isCollapsed && selection.containsNode(log, true);
      // Keep memory bounded for servers that print continuously for hours.
      const trim = !data.reset && data.text.length && log.textContent.length + data.text.length > 512 * 1024;
      if ((data.reset || trim) && selecting) {
        timer = setTimeout(() => output(data), 300);
        return;
      }
      const follow = offset == null || log.scrollHeight - log.scrollTop - log.clientHeight < 5;
      if (data.reset) log.textContent = data.text;
      else if (trim) log.textContent = log.textContent.slice(-256 * 1024) + data.text;
      else if (data.text) log.append(data.text);
      if (data.reset || data.truncated) truncated.hidden = !data.truncated;
      if (trim) truncated.hidden = false;
      offset = data.offset;
      if (follow && !selecting) log.scrollTop = log.scrollHeight;
      if (shell.status === "running") timer = setTimeout(poll, 1000);
    }

    function poll() { reading = read(); }
    async function read() {
      try {
        const data = await api(path() + (offset == null ? "" : `?offset=${encodeURIComponent(offset)}`));
        if (!detail.isConnected) return;
        error.textContent = "";
        render(data.shell);
        output(data);
      } catch (e) {
        if (!detail.isConnected) return;
        if (!shell) info.textContent = "";
        error.textContent = e.message;
        syncButtons();
        if (e.status !== 404) timer = setTimeout(poll, 3000);
      }
    }

    async function act(action) {
      if (busy) return;
      busy = true;
      syncButtons();
      // Serialize with any outstanding read: it may have already observed the command exiting.
      await reading;
      if (!detail.isConnected) return;
      const allowed = !error.textContent && actions(shell).includes(action);
      if (!allowed || (action !== "stop" && !confirmReplay(shell, action))) {
        busy = false;
        syncButtons();
        return;
      }
      clearTimeout(timer);
      try {
        const result = await api(`${path()}/${action}`, { method: "POST", body: {} });
        if (!detail.isConnected) return;
        render(result.shell);
      } catch (e) {
        if (detail.isConnected) fail(e);
      } finally {
        if (detail.isConnected) {
          busy = false;
          syncButtons();
          poll(); // drain the final output after stop, or read the new run from its own cursor
        }
      }
    }
    poll();
  }
}
