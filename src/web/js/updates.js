// Desktop updates live in the main process. One subscription for the window, not one per visit to Settings.
import { $, $$, fmtBytes, fmtTime } from "./util.js";
import { hasUnsavedEditors } from "./dock.js";

const updates = window.cpd?.updates;
const STATUS = {
  loading: "正在读取…", idle: "等待检查", checking: "正在检查…", current: "已是最新版本",
  available: "有新版本", downloading: "正在下载…", ready: "已下载，等待重启",
  installing: "正在重启更新…", error: "更新失败", disabled: "更新不可用",
};
const ACTIONS = { get: "读取更新状态", check: "检查更新", download: "下载更新", install: "重启更新", configure: "保存更新设置" };
let state = null, pending = null, failure = null, dismissed = null;
let subscriptionFailed = false;

export function initUpdates() {
  if (!updates) return;
  for (const entry of $$('#sideMe, #nav [data-nav="settings"]')) {
    const badge = document.createElement("span");
    badge.className = "update-badge pill accent";
    badge.hidden = true;
    entry.insertBefore(badge, $(".side-caret", entry));
  }
  try {
    const unsubscribe = updates.subscribe((next) => {
      state = next;
      failure = null;
      render();
    });
    window.addEventListener("pagehide", () => unsubscribe(), { once: true });
  } catch { subscriptionFailed = true; }
  request("get");
}

async function request(method, patch) {
  if (!updates || pending) return;
  if (method === "install") {
    if (state?.phase !== "ready") return;
    if (hasUnsavedEditors()) {
      failure = { method, message: "工作区中有未保存的编辑器标签，请先保存修改，再重启更新。" };
      render();
      return;
    }
  }
  const before = state;
  pending = method;
  failure = null;
  render();
  try {
    const next = method === "configure" ? await updates.configure(patch) : await updates[method]();
    // A background notification can overtake the initial snapshot or a command's acknowledgement.
    if (state === before || (method === "check" && state.phase === "checking") ||
        (method === "download" && state.phase === "downloading") || method === "install" || method === "configure") state = next;
  } catch (e) {
    if (method !== "get" || state === before) {
      const detail = e?.message || (typeof e === "string" ? e : "");
      failure = { method, message: `${ACTIONS[method]}失败${detail ? `：${detail}` : "，请稍后重试。"}` };
    }
  } finally {
    pending = null;
    render();
  }
}

export function mountUpdates(card) {
  card.innerHTML = `<div class="update-head">
    <div class="actions"><h2 id="updateTitle">关于与更新</h2><span class="pill" role="status"></span></div>
    <div class="actions">
      <button type="button" class="button" data-update="get">重试</button>
      <button type="button" class="button" data-update="check">检查更新</button>
      <button type="button" class="button" data-update="download">下载更新</button>
      <button type="button" class="button" data-update="install">重启更新</button>
      <button type="button" class="button secondary" data-update="later">稍后</button>
    </div>
  </div>
  <div class="update-versions"><span>Claude Pro · 当前版本 <strong class="mono" data-current></strong></span>
    <span data-version>可用版本 <strong class="mono"></strong></span><span class="muted" data-checked></span></div>
  <div class="update-progress"><progress max="100" aria-label="下载进度"></progress><span></span></div>
  <div class="update-message" role="status"></div>
  <div class="update-notes"><strong>更新说明</strong><div></div></div>
  <div class="update-prefs">
    <label><input type="checkbox" role="switch" name="autoCheck">自动检查更新</label>
    <label><input type="checkbox" role="switch" name="autoDownload">自动下载更新</label>
    <span class="muted">下载后，重启安装的时间由你决定。</span>
  </div>`;
  for (const button of $$('[data-update]', card)) {
    button.addEventListener("click", () => {
      const method = button.dataset.update;
      if (method === "later") {
        dismissed = state.version;
        render();
      } else request(method);
    });
  }
  for (const input of $$("input", card)) {
    input.addEventListener("change", () => request("configure", { [input.name]: input.checked }));
  }
  render();
}

function render() {
  const s = state || {};
  const phase = s.phase || (!updates ? "disabled" : failure ? "error" : "loading");
  const offered = phase === "available" || phase === "ready";
  const notify = offered && (!dismissed || dismissed !== s.version);
  for (const badge of $$(".update-badge")) {
    badge.hidden = !notify;
    badge.textContent = notify ? (phase === "ready" ? "待重启" : "有更新") : "";
  }
  const card = $("#updateCard");
  if (!card) return;
  const find = (sel) => $(sel, card);
  const status = find(".pill");
  status.textContent = STATUS[phase];
  status.className = `pill ${{ current: "ok", ready: "ok", available: "accent", downloading: "accent", error: "off" }[phase] || ""}`;
  find("[data-current]").textContent = s.current ? `v${s.current}` : $("#brandVersion")?.textContent || "—";
  find("[data-version]").hidden = !s.version || s.version === s.current;
  find("[data-version] strong").textContent = s.version ? `v${s.version}` : "";
  find("[data-checked]").textContent = s.lastChecked ? `上次检查：${fmtTime(s.lastChecked)}` : "";
  const notes = find(".update-notes div");
  notes.parentElement.hidden = !s.notes;
  if (notes.textContent !== (s.notes || "")) notes.textContent = s.notes || "";

  const progress = find("progress");
  progress.parentElement.hidden = phase !== "downloading";
  if (phase === "downloading") {
    progress.value = Math.min(100, Math.max(0, s.progress || 0));
    const bytes = `${fmtBytes(s.transferred)}${s.total ? ` / ${fmtBytes(s.total)}` : ""}`;
    find(".update-progress span").textContent = `${Math.round(progress.value)}% · ${bytes}`;
  }
  const message = find(".update-message");
  message.textContent = failure?.message || s.message || (!updates ? "当前环境不支持应用内更新。" :
    subscriptionFailed ? "无法接收后台更新通知，请手动刷新状态。" : offered && !notify ? "已收起此版本的更新提醒。" : "");
  message.hidden = !message.textContent;
  message.classList.toggle("warning", !!failure || phase === "error" || (phase === "ready" && !!s.message));

  // After an updater error the main process discards the installer metadata, even if version is still shown.
  // Only a rejected bridge call that left the offer intact can retry download directly.
  const retryDownload = phase === "available" && failure?.method === "download";
  const retryCheck = phase === "error" || failure?.method === "check";
  const check = find('[data-update="check"]'), download = find('[data-update="download"]');
  const refresh = find('[data-update="get"]');
  refresh.hidden = !subscriptionFailed && failure?.method !== "get";
  refresh.textContent = failure?.method === "get" ? "重试" : "刷新状态";
  check.hidden = !state || !(retryCheck || ["idle", "current", "available"].includes(phase));
  check.textContent = retryCheck ? "重试检查" : "检查更新";
  check.classList.toggle("secondary", phase === "available");
  download.hidden = phase !== "available";
  download.textContent = retryDownload ? "重试下载" : "下载更新";
  find('[data-update="install"]').hidden = phase !== "ready";
  find('[data-update="later"]').hidden = !notify;
  for (const button of $$("button", card)) button.disabled = !!pending;
  find(".update-prefs").hidden = !state;
  for (const input of $$("input", card)) {
    if (pending !== "configure") input.checked = !!s[input.name];
    input.disabled = !!pending || phase === "installing" || phase === "disabled";
  }
}
