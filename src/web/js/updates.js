// Desktop updates live in the main process. One subscription for the window, not one per visit to Settings.
import { $, $$, fmtBytes, fmtTime } from "./util.js";
import { hasUnsavedEditors } from "./dock.js";
import { openBackgroundShells } from "./background-shells.js";

const updates = window.cpd?.updates;
const STATUS = {
  loading: "正在读取…", idle: "等待检查", checking: "正在检查…", current: "已是最新版本",
  available: "有新版本", downloading: "正在下载…", ready: "已下载，等待重启",
  installing: "正在重启更新…", error: "更新失败", disabled: "更新不可用",
};
const ACTIONS = { get: "读取更新状态", check: "检查更新", download: "下载更新", install: "重启更新", configure: "保存更新设置" };
let state = null, pending = null, failure = null, dismissed = null;
let subscriptionFailed = false, directInstall = false;

export function initUpdates() {
  if (!updates) return;
  mountPopover();
  wireActions($(".brand"));
  for (const entry of $$('#sideMe, #nav [data-nav="settings"]')) {
    const badge = document.createElement("span");
    badge.className = "update-badge pill accent";
    badge.hidden = true;
    entry.insertBefore(badge, $(".side-caret", entry));
  }
  let unsubscribe;
  try {
    unsubscribe = updates.subscribe((next) => {
      state = next;
      failure = null;
      render();
    });
  } catch { subscriptionFailed = true; }
  window.addEventListener("pagehide", () => {
    closeUpdatePopover();
    unsubscribe?.();
  }, { once: true });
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

// All surfaces share the snapshot and pending/dirty guards. Only static markup goes here.
const controls = `<div class="actions update-actions">
  <button type="button" class="button" data-update="get">重试</button>
  <button type="button" class="button" data-update="check">检查更新</button>
  <button type="button" class="button" data-update="download">下载更新</button>
  <button type="button" class="button secondary" data-manage-shells hidden>管理后台命令</button>
  <button type="button" class="button" data-update="install">重启更新</button>
  <button type="button" class="button secondary" data-update="later">稍后</button>
</div>`;
const details = `<div class="update-versions"><span><span class="update-product">Claude Pro · </span>当前版本 <strong class="mono" data-current></strong></span>
  <span data-version>可用版本 <strong class="mono"></strong></span><span class="muted" data-checked></span></div>
<div class="update-progress"><progress max="100" aria-label="下载进度"></progress><span></span></div>
<div class="update-message" role="status"></div>
<div class="update-notes"><strong>更新说明</strong><div></div></div>`;

function wireActions(root) {
  $("[data-manage-shells]", root)?.addEventListener("click", () => {
    closeUpdatePopover();
    openBackgroundShells();
  });
  for (const button of $$('[data-update]', root)) {
    button.addEventListener("click", (event) => {
      const method = button.dataset.update;
      if (method === "install") {
        if (!event.isTrusted) return; // Native keyboard activation also produces a trusted click.
        directInstall = button.id === "restartUpdate";
      }
      if (method === "later") {
        dismissed = state.version;
        if (root.popover) root.hidePopover();
        render();
      } else request(method);
    });
  }
}

export function closeUpdatePopover() {
  $("#updatePopover:popover-open")?.hidePopover();
}

function mountPopover() {
  const trigger = $("#versionUpdates"), panel = $("#updatePopover");
  trigger.disabled = false;
  panel.innerHTML = `<div class="update-head">
    <div class="actions"><h2 id="updatePopoverTitle">应用更新</h2><span class="pill" role="status"></span></div>
    <button type="button" class="icon-btn" popovertarget="updatePopover" popovertargetaction="hide" aria-label="关闭更新面板" autofocus>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>
    </button>
  </div>${details}${controls}`;
  wireActions(panel);
  // Native popover handles outside clicks and focus return. Escape must not also close the drawer or stop a turn.
  let events;
  panel.addEventListener("beforetoggle", (e) => {
    const opening = e.newState === "open";
    trigger.setAttribute("aria-expanded", String(opening));
    events?.abort();
    if (!opening) return;
    render(true);
    events = new AbortController();
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      panel.hidePopover();
      trigger.focus({ preventScroll: true });
    }, { capture: true, signal: events.signal });
    document.addEventListener("focusin", (event) => {
      if (event.target !== trigger && !panel.contains(event.target)) panel.hidePopover();
    }, { signal: events.signal });
  });
}

export function mountUpdates(card) {
  card.innerHTML = `<div class="update-head">
    <div class="actions"><h2 id="updateTitle">关于与更新</h2><span class="pill" role="status"></span></div>
    ${controls}
  </div>${details}
  <div class="update-prefs">
    <label><input type="checkbox" role="switch" name="autoCheck">自动检查更新</label>
    <label><input type="checkbox" role="switch" name="autoDownload">自动下载更新</label>
    <span class="muted">下载后，重启安装的时间由你决定。</span>
  </div>`;
  wireActions(card);
  for (const input of $$("input", card)) {
    input.addEventListener("change", () => request("configure", { [input.name]: input.checked }));
  }
  render();
}

// Short labels fit beside the version even when the sidebar also has a collapse button.
const signals = {
  idle: ["", "m4 6 4 4 4-4"],
  current: ["", "m3 8 3 3 7-7"],
  checking: ["检查中"],
  available: ["新版", "M8 2v8m-4-4 4 4 4-4M3 13h10"],
  downloading: [""],
  installing: ["重启中"],
  error: ["异常", "M8 3v6m0 3v.5"],
};

function renderVersion(s, phase, notify, percent) {
  const trigger = $("#versionUpdates"), restart = $("#restartUpdate");
  restart.hidden = phase !== "ready" || !notify;
  restart.disabled = !!pending;
  const warning = failure || s.needsRepair || (phase === "ready" && s.message);
  const muted = !notify && phase === "available";
  const signal = warning ? "error" : muted || !signals[phase] ? "idle" : phase;
  const [label, path] = signals[signal];
  const text = signal === "downloading" ? `${percent}%` : "";
  const version = s.version && s.version !== s.current ? `v${s.version}` : "";
  const status = ["应用更新", warning ? "需要处理" : STATUS[phase], text, version].filter(Boolean).join(" · ");
  trigger.dataset.signal = signal;
  trigger.title = status;
  $("#versionStatus").textContent = status;
  $(".version-signal path", trigger).setAttribute("d", path || "");
  $(".version-signal span", trigger).textContent = s.needsRepair ? "需修复" : text || label;
}

function render(opening = false) {
  const s = state || {};
  const phase = s.phase || (!updates ? "disabled" : failure ? "error" : "loading");
  // A restart may be refused immediately or fail later via the subscription.
  const showIssue = directInstall && !pending && (failure || phase !== "installing");
  if (showIssue) {
    directInstall = false;
    if (!failure && !s.message) failure = { method: "install", message: "未能重启更新，请稍后重试。" };
  }
  const offered = phase === "available" || phase === "ready";
  const notify = offered && (!dismissed || dismissed !== s.version);
  for (const badge of $$(".update-badge")) {
    badge.hidden = !notify;
    badge.textContent = notify ? (phase === "ready" ? "待重启" : "有更新") : "";
  }
  const percent = Math.min(100, Math.max(0, Number(s.progress) || 0));
  if (updates) renderVersion(s, phase, notify, Math.round(percent));
  const panel = $("#updatePopover");
  if (opening || panel.matches(":popover-open")) renderPanel(panel, s, phase, notify, percent);
  else if (showIssue && !$("#sideDrawer").inert && $("#versionUpdates").checkVisibility()) {
    panel.showPopover({ source: $("#versionUpdates") });
  }
  const card = $("#updateCard");
  if (card) renderPanel(card, s, phase, notify, percent);
}

function renderPanel(card, s, phase, notify, percent) {
  const find = (sel) => $(sel, card);
  const focused = document.activeElement;
  const status = find(".pill");
  if (status.textContent !== STATUS[phase]) status.textContent = STATUS[phase];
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
    progress.value = percent;
    const bytes = `${fmtBytes(s.transferred)}${s.total ? ` / ${fmtBytes(s.total)}` : ""}`;
    find(".update-progress span").textContent = `${Math.round(progress.value)}% · ${bytes}`;
  }
  const message = find(".update-message");
  message.textContent = failure?.message || s.message || (!updates ? "当前环境不支持应用内更新。" :
    subscriptionFailed ? "无法接收后台更新通知，请手动刷新状态。" : !notify && ["available", "ready"].includes(phase) ? "已收起此版本的更新提醒。" : "");
  message.hidden = !message.textContent;
  message.classList.toggle("warning", !!failure || !!s.needsRepair || phase === "error" || (phase === "ready" && !!s.message));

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
  find("[data-manage-shells]").hidden = phase !== "ready" || !s.message?.includes("后台命令");
  find('[data-update="install"]').hidden = phase !== "ready";
  find('[data-update="later"]').hidden = !notify;
  for (const button of $$("[data-update], [data-manage-shells]", card)) button.disabled = !!pending;
  if (card.popover) {
    // Keep keyboard focus in the panel if an action disappears; never autofocus restart.
    if (card.contains(focused) && (focused.hidden || focused.disabled)) find(".icon-btn").focus({ preventScroll: true });
    return;
  }
  find(".update-prefs").hidden = !state;
  for (const input of $$("input", card)) {
    if (pending !== "configure") input.checked = !!s[input.name];
    input.disabled = !!pending || phase === "installing" || phase === "disabled";
  }
}
