// The panel beside a conversation: the folder it works in (its 工作区) as in VS Code, the file tree and the editor with
// a tab for each file open (dock-workbench.js). One workbench per workspace, kept while the page is open (an editor
// with unsaved changes stays as it is while the page shows another conversation) and remembered for the next visit
// (localStorage cpDock:<workspace>).
//
// The views tell us the folder AND the conversation: two sessions in the same folder share a workbench,
// never a browser. Switching modes or leaving the conversation hides the previous pane without closing it.

import { $, $$ } from "./util.js";
import { workbench } from "./dock-workbench.js";
import { browserPanel, BROWSER_ICON } from "./dock-browser.js";
import { workspaceKey } from "./dock-util.js";

const mobile = matchMedia("(max-width: 860px)");
const app = $(".app");
const root = $("#dock");
const store = {
  get: (k, d = null) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } },
  set: (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch { /* full, private mode */ } },
};
const state = {
  open: store.get("cpDockOpen") === "1" && !mobile.matches,
  browsing: false,
  width: Number(store.get("cpDockWidth")) || 0,
  space: null, // the workspace shown: {key, cwd, wb}
  spaces: new Map(),
};

const TREE_ICON = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M9 4v16"/></svg>';
const TERMINAL_ICON = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="4" width="19" height="16" rx="2.5"/><path d="m6.5 9 3.5 3-3.5 3M13 15h4"/></svg>';
const CLOSE = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>';
export const DOCK_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M14.5 4v16"/></svg>';
const canUseTerminal = window.cpd?.platform === "win32" && Boolean(window.cpd.openProjectTerminal);
// When the dock is closed the conversation header has direct ways into the terminal and the browser.
export const dockButton = () => (canUseTerminal ? `<button type="button" class="icon-btn" data-show-terminal title="打开终端（Ctrl+\`）" aria-label="打开终端" ${state.space ? "" : "disabled"}>${TERMINAL_ICON}</button>` : "")
  + (browser ? `<button type="button" class="icon-btn" data-show-browser title="打开内置浏览器" aria-label="打开内置浏览器" ${browser.scope ? "" : "disabled"}>${BROWSER_ICON}</button>` : "")
  + `<button type="button" class="icon-btn dock-toggle" data-dock-toggle title="文件（Ctrl+P 查找文件）" aria-label="文件" aria-pressed="${state.open && !state.browsing && Boolean(state.space)}" ${state.space ? "" : "disabled"}>${DOCK_ICON}</button>`;

root.innerHTML = `<div class="dock-resize" title="拖动调整宽度"></div>
  <div class="dock-head"><span class="dock-title"></span>
    ${window.cpd?.browser ? '<button type="button" class="dock-mode" data-h="browser"></button>' : ""}
    <button type="button" class="icon-btn" data-h="tree" title="显示 / 隐藏文件列表" aria-label="文件列表">${TREE_ICON}</button>
    <button type="button" class="icon-btn" data-h="terminal" aria-label="终端" aria-keyshortcuts="Control+\`" hidden>${TERMINAL_ICON}</button>
    <button type="button" class="icon-btn" data-h="close" title="收起面板" aria-label="收起面板">${CLOSE}</button></div>
  <div class="dock-body"></div>`;
const body = $(".dock-body", root);
const terminal = $("[data-h=terminal]", root);
const mode = $("[data-h=browser]", root);
const browser = browserPanel(body, () => showBrowser(false));

// ---------------------------------------------------------------- layout

function applyWidth() {
  const side = app.classList.contains("side-collapsed") ? 0 : 284;
  const max = Math.max(320, innerWidth - side - 380);
  // (at first: half the window, leaving the conversation 440 px where it can)
  const w = Math.round(Math.min(max, Math.max(320, state.width || Math.min(innerWidth * 0.5, innerWidth - side - 440))));
  app.style.setProperty("--dock-w", `${w}px`);
}
function layout() {
  const shown = Boolean(state.open && (state.browsing ? browser?.scope : state.space));
  app.classList.toggle("dock-open", shown);
  for (const b of $$("[data-dock-toggle]")) { b.setAttribute("aria-pressed", String(shown && !state.browsing)); b.disabled = !state.space; }
  for (const b of $$("[data-show-terminal]")) b.disabled = !state.space;
  for (const b of $$("[data-show-browser]")) b.disabled = !browser?.scope;
  applyWidth();
  browser?.setShown(shown && state.browsing);
  const wb = state.space?.wb;
  if (wb) {
    wb.el.hidden = state.browsing;
    wb.setShown(shown && !state.browsing);
  }
  paintHead();
}
addEventListener("resize", applyWidth);
new MutationObserver(applyWidth).observe(app, { attributes: true, attributeFilter: ["class"] });

{
  const handle = $(".dock-resize", root);
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add("dragging");
    document.body.classList.add("dock-dragging");
    const move = (ev) => { state.width = innerWidth - ev.clientX; applyWidth(); };
    const up = () => {
      handle.classList.remove("dragging");
      document.body.classList.remove("dock-dragging");
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      store.set("cpDockWidth", String(Math.round(parseFloat(app.style.getPropertyValue("--dock-w")) || state.width)));
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
  });
  handle.addEventListener("dblclick", () => { state.width = 0; store.set("cpDockWidth", null); applyWidth(); });
}

// the header: the folder, and the tree as it is in its workbench
function paintHead() {
  const s = state.space;
  const title = $(".dock-title", root);
  title.textContent = state.browsing ? "内置浏览器" : s?.cwd || "";
  title.title = title.textContent;
  if (mode) {
    mode.hidden = !browser.scope;
    mode.disabled = state.browsing && !s;
    mode.title = state.browsing ? "切换到工作区" : "切换到浏览器";
    mode.setAttribute("aria-pressed", String(state.browsing));
    mode.innerHTML = state.browsing ? `${DOCK_ICON}工作区` : `${BROWSER_ICON}浏览器`;
  }
  terminal.hidden = !s || !canUseTerminal;
  const st = s?.wb?.state() || {};
  const panel = Boolean(st.panel && !state.browsing);
  terminal.title = s ? `${panel ? "隐藏终端" : "显示终端"}（Ctrl+\`）\n${s.cwd}` : "";
  terminal.setAttribute("aria-pressed", String(panel));
  const tree = $("[data-h=tree]", root);
  tree.hidden = state.browsing;
  tree.setAttribute("aria-pressed", String(Boolean(st.tree)));
  tree.disabled = !st.treeToggle;
}
$(".dock-head", root).addEventListener("click", (e) => {
  const h = e.target.closest("[data-h]")?.dataset.h;
  const wb = state.space?.wb;
  if (h === "close") toggleDock(false);
  else if (h === "browser") { if (state.browsing) toggleDock(true); else showBrowser(); }
  else if (h === "tree") wb?.toggleTree();
  else if (h === "terminal" && e.isTrusted && !terminal.hidden) {
    if (state.browsing) showTerminal(); else wb?.toggleTerminal();
  }
});
document.addEventListener("click", (e) => {
  if (e.target.closest("[data-dock-toggle]")) toggleDock();
  else if (e.target.closest("[data-show-browser]")) showBrowser();
  else if (e.isTrusted && e.target.closest("[data-show-terminal]") && !terminal.hidden) showTerminal();
});

// ---------------------------------------------------------------- workspaces

// What was open the last time. (Before 2026-11-26 each file was a tab of the panel: {tabs, active}.)
function savedOf(key) {
  let saved = null;
  try { saved = JSON.parse(store.get(`cpDock:${key}`) || "null"); } catch { /* none */ }
  if (!saved || typeof saved !== "object") return {};
  if (!Array.isArray(saved.tabs)) return saved;
  const tabs = saved.tabs.filter((t) => t && typeof t === "object");
  const open = [...tabs.filter((t) => t.k === "file" && typeof t.p === "string").map((t) => t.p), ...tabs.flatMap((t) => (t.k === "files" && Array.isArray(t.open) ? t.open : []))];
  return { open };
}

function spaceFor(cwd) {
  const key = workspaceKey(cwd);
  let s = state.spaces.get(key);
  if (s) return s;
  s = { key, cwd, wb: null };
  state.spaces.set(key, s);
  s.wb = workbench({
    cwd, key,
    save: () => { if (s.wb) store.set(`cpDock:${key}`, JSON.stringify(s.wb.persist())); },
    changed: () => { if (state.space === s && s.wb) paintHead(); },
  }, savedOf(key));
  s.wb.el.hidden = true;
  body.appendChild(s.wb.el);
  return s;
}

// ---------------------------------------------------------------- what the views and keys call

export const dockWorkspace = () => state.space?.cwd || null;

// The sidebar can ask for the current folder's files without changing the conversation.
export function setDockWorkspace(cwd, scope = cwd ? browser?.scope : "") {
  const key = cwd ? workspaceKey(cwd) : null;
  if (key !== (state.space?.key ?? null)) {
    if (state.space) { state.space.wb.el.hidden = true; state.space.wb.setShown(false); }
    state.space = cwd ? spaceFor(cwd) : null;
  } else if (!browser || scope === browser.scope) return;
  browser?.watch(scope);
  layout();
}

function showBrowser(manual = true) {
  if (!browser?.scope) return;
  if (!state.open || !state.browsing) {
    state.open = state.browsing = true;
    layout();
  }
  if (manual) browser.focusAddress();
}

export function toggleDock(open = !state.open || state.browsing) {
  if (open && !state.space) return;
  state.open = open;
  state.browsing = false;
  if (!mobile.matches) store.set("cpDockOpen", open ? "1" : null);
  layout();
  if (open) state.space.wb.focus();
}

function ready() {
  const s = state.space;
  if (!s) return null;
  if (!state.open || state.browsing) toggleDock(true);
  return s;
}

export function openFilesTab({ focusSearch = true } = {}) {
  const s = ready();
  if (!s) return;
  if (focusSearch) s.wb.focusSearch(); else s.wb.focusTree();
}

export function openFile(path) {
  ready()?.wb.openFile(path);
}

function showTerminal(create = false) {
  const wasOpen = state.open && !state.browsing;
  const wb = ready()?.wb;
  if (wb) wb.terminalKey(create, wasOpen);
}

// Workbench shortcuts, taken before the editor or terminal sees them.
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.altKey || !state.space || $(".modal-back")) return;
  if (e.ctrlKey && e.code === "Backquote" && !terminal.hidden && e.isTrusted) {
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) showTerminal(e.shiftKey);
  } else if (!e.shiftKey && e.key.toLowerCase() === "p") {
    e.preventDefault();
    e.stopPropagation();
    openFilesTab({ focusSearch: true });
  }
}, true);

// Settings hides the dock, but inactive tabs and other workspaces still hold their drafts.
export function hasUnsavedEditors() {
  for (const s of state.spaces.values()) if (s.wb?.dirty) return true;
  return false;
}

addEventListener("beforeunload", (e) => {
  if (hasUnsavedEditors()) { e.preventDefault(); e.returnValue = ""; }
});
mobile.addEventListener("change", () => { if (mobile.matches && state.open) toggleDock(false); });

layout();
