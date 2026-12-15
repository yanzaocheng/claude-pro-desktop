// The app's page (loaded by electron/main.js from app://claude-pro): one page, routed by the address's #fragment.
// This module starts it; the others are its parts.

import { esc, main, api, toast, fail, $ } from "./util.js";
import { modal } from "./dialogs.js";
import { view, mobileLayout, app } from "./view.js";
import { route } from "./router.js";
import { loadWorkspace, watchWorkspace, workspaceLive, wireSidebar } from "./workspace.js";
import { closeUpdatePopover, initUpdates } from "./updates.js";

const theme = localStorage.getItem("cpTheme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
document.documentElement.dataset.theme = theme;
$("#themeToggle").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("cpTheme", next);
});
window.addEventListener("hashchange", route);
wireSidebar();
initUpdates();
// the account's menu: settings and the other pages
export function showUserMenu(open) {
  $("#userMenu").classList.toggle("hidden", !open);
  $("#sideMe").classList.toggle("open", open);
  $("#sideMe").setAttribute("aria-expanded", String(open));
}
app.showUserMenu = showUserMenu;
$("#sideMe").addEventListener("click", () => showUserMenu($("#userMenu").classList.contains("hidden")));
document.addEventListener("mousedown", (e) => { if (!e.target.closest("#userMenu, #sideMe")) showUserMenu(false); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape") showUserMenu(false); });
const drawer = $(".side"), mobileMenu = $("#menuBtn");
export function setDrawer(open, { focus = false } = {}) {
  const mobile = mobileLayout.matches;
  open = mobile && open;
  if (focus && !open) mobileMenu.focus({ preventScroll: true });
  $(".app").classList.toggle("nav-open", open);
  mobileMenu.setAttribute("aria-expanded", String(open));
  drawer.inert = mobile && !open;
  main.inert = open;
  if (open && focus) $("#drawerClose")?.focus({ preventScroll: true });
  if (!open) { showUserMenu(false); closeUpdatePopover(); }
}
app.setDrawer = setDrawer;
const toggleDrawer = () => {
  view.closeMenu?.();
  setDrawer(!$(".app").classList.contains("nav-open"), { focus: true });
};
mobileMenu.addEventListener("click", toggleDrawer);
$("#drawerClose")?.addEventListener("click", toggleDrawer);
$("#sideBackdrop").addEventListener("click", () => { view.closeMenu?.(); setDrawer(false, { focus: true }); });
drawer.addEventListener("click", (e) => { if (e.target.closest('a[href^="#/"]')) { view.closeMenu?.(); setDrawer(false); } });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !view.closeMenu && !$(".modal-back") && $(".app").classList.contains("nav-open")) setDrawer(false, { focus: true }); });
mobileLayout.addEventListener("change", () => { view.closeMenu?.(); setDrawer(false); syncVisualHeight(); });
function syncVisualHeight() {
  const viewport = window.visualViewport;
  if (!mobileLayout.matches || !viewport || Math.abs(viewport.scale - 1) > 0.03) { document.documentElement.style.removeProperty("--visible-height"); return; }
  document.documentElement.style.setProperty("--visible-height", `${Math.round(viewport.height)}px`);
}
window.visualViewport?.addEventListener("resize", syncVisualHeight);
// 收起侧栏 (desktop): its button, the rail's, Ctrl+B (⌘B); kept for the next visits
const sideCollapsed = () => $(".app").classList.contains("side-collapsed");
function setSideHidden(hidden, { focus = false } = {}) {
  if (hidden) closeUpdatePopover();
  view.closeMenu?.();
  showUserMenu(false);
  $("#tip")?.classList.add("hidden");
  $(".app").classList.toggle("side-collapsed", hidden);
  $("#sideHide").setAttribute("aria-expanded", String(!hidden));
  $("#sideShow").setAttribute("aria-expanded", String(!hidden));
  try { if (hidden) localStorage.setItem("cpSideHidden", "1"); else localStorage.removeItem("cpSideHidden"); } catch { /* private mode */ }
  if (focus) (hidden ? $("#sideShow") : $("#sideHide")).focus({ preventScroll: true });
}
setSideHidden(localStorage.getItem("cpSideHidden") === "1");
$("#sideHide").addEventListener("click", () => setSideHidden(true, { focus: true }));
$("#sideShow").addEventListener("click", () => setSideHidden(false, { focus: true }));
document.addEventListener("keydown", (e) => {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "b" || mobileLayout.matches) return;
  e.preventDefault();
  setSideHidden(!sideCollapsed());
});
setDrawer(false);
syncVisualHeight();
// The kernel took up new code (the app was updated while this page stayed open): the API may differ from the page.
let pageCode = null, toldReload = false;
function noteServerCode(p) {
  if (!p?.code) return;
  pageCode ??= p.code;
  if (p.code === pageCode || toldReload) return;
  toldReload = true;
  const el = document.createElement("div");
  el.className = "reload-note"; // (not .toast: toast() reuses and removes that one)
  el.innerHTML = `Claude Pro 已更新到 v${esc(p.version)}：<button type="button" class="button small" data-reload>刷新页面</button>`;
  el.querySelector("[data-reload]").addEventListener("click", () => { if (window.cpd?.confirmReload?.() ?? true) location.reload(); });
  document.body.appendChild(el);
}
let pingTick = 0;
api("/api/ping").then((p) => {
  noteServerCode(p);
  $("#brandVersion").textContent = `v${p.version}`;
  if (p.machine) $("#sideMe").title = `设置与更多 · ${p.machine}`;
  route();
  loadWorkspace();
  watchWorkspace();
  noticeNoProvider();
}).catch(() => {});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !workspaceLive) { watchWorkspace(); loadWorkspace(); }
});
// A first start (nothing connected, not even 7bit.fun): said at once, with the way to the page that adds one. Once a
// browser session, and not on that page.
function noticeNoProvider() {
  if (sessionStorage.getItem("cpNoProviderShown")) return;
  api("/api/providers").then((v) => {
    if (v.gateway?.connected || [...(v.presets || []), ...(v.custom || [])].some((x) => x.connected)) return;
    if (location.hash.startsWith("#/providers") || sessionStorage.getItem("cpNoProviderShown")) return;
    sessionStorage.setItem("cpNoProviderShown", "1");
    const m = modal({
      title: "先添加一个模型供应商",
      body: `<p style="margin:0 0 10px">Claude Pro 需要连上至少一个模型供应商才能工作：7bit.fun、DeepSeek、Kimi、OpenAI、OpenRouter……也可以是任何兼容 Anthropic 或 OpenAI 接口的服务。</p><p class="muted" style="margin:0;font-size:13px">添加之后，在「模型与供应商」里还能勾选会话里要用的模型、设置默认模型。</p>`,
      foot: '<button class="button secondary" data-close>稍后</button><button class="button" id="goAddProvider">添加供应商</button>',
    });
    $("#goAddProvider", m.el).addEventListener("click", () => {
      m.close();
      sessionStorage.setItem("cpOpenAdd", "1");
      if (location.hash === "#/providers") route(); else location.hash = "#/providers";
    });
    $("#goAddProvider", m.el).focus();
  }).catch(() => {});
}
// keep the kernel's version fresh every 30s; only fall back to polling the sidebar if SSE is disconnected
setInterval(() => {
  const visible = document.visibilityState === "visible";
  if (visible && !workspaceLive) loadWorkspace();
  if (!visible || ++pingTick % 2 === 0) api("/api/ping").then((p) => { noteServerCode(p); }).catch(() => {});
}, 15_000);
