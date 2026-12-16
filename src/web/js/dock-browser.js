// Browser chrome only. The tabs (including hidden ones) and the actual page belong to the main process.
import { $, $$ } from "./util.js";
import { CLOSE_ICON, workspaceKey } from "./dock-util.js";

const api = window.cpd?.browser;
export const newBrowserScope = (cwd) => `new:${workspaceKey(cwd) || "default"}`;
export const sessionBrowserScope = (id) => id ? `s:${id}` : "";

const icon = (paths) => `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
export const BROWSER_ICON = icon('<circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/>');
const RELOAD = icon('<path d="M20 10a8 8 0 1 0-.6 6M20 4v6h-6"/>');
const EXTERNAL = icon('<path d="M14 4h6v6M20 4l-9 9M10 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4"/>');
const EXPAND = icon('<path d="M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5"/>');
const RESTORE = icon('<path d="M9 4v5H4m16 0h-5V4m0 16v-5h5M4 15h5v5"/>');
const button = (action, label, svg) => `<button type="button" class="icon-btn" data-browser="${action}" title="${label}" aria-label="${label}">${svg}</button>`;

function addressURL(input) {
  const text = input.trim();
  if (!text || /^[/?#\\]/.test(text)) return null;
  let url = text;
  if (!/^https?:\/\//i.test(text)) {
    // A host with a port isn't a scheme. Never turn file:, javascript:, etc. into an address.
    if (/^[a-z][\w+.-]*:/i.test(text) && !/^(localhost|[^:/?#]+\.[^:/?#]+):\d+([/?#]|$)/i.test(text)) return null;
    const local = /^(localhost|127\.0\.0\.1|\[::1\])([:/?#]|$)/i.test(text);
    url = (local ? "http://" : "https://") + text;
  }
  try {
    const parsed = new URL(url);
    return ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password ? parsed.href : null;
  } catch { return null; }
}

// A WebContentsView sits above even the DOM's top layer. Take it off screen while the shell owns
// the pointer (menus, dialogs, resize grip), or a floating message actually overlaps the page.
function nativeViewport(slot) {
  let scope = "", id = null, bounds = null;
  function hide() {
    if (bounds) api.layout(scope, id, null);
    bounds = null;
    slot.tabIndex = -1;
  }
  function covered(r) {
    if (document.fullscreenElement?.contains(slot)) return false;
    if (document.body.classList.contains("dock-dragging") || $(".app.nav-open")) return true;
    for (const node of $$(".modal-back, .zoom, .pop, dialog[open], :popover-open")) {
      if (node.checkVisibility({ visibilityProperty: true })) return true;
    }
    for (const node of $$(".tip, .quote-pop, .toast, .reload-note, .auth-stack, .user-menu")) {
      if (!node.checkVisibility({ visibilityProperty: true })) continue;
      const b = node.getBoundingClientRect();
      if (b.left < r.right && b.right > r.left && b.top < r.bottom && b.bottom > r.top) return true;
    }
    return false;
  }
  function update() {
    if (id == null || document.hidden || !slot.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return hide();
    const r = slot.getBoundingClientRect();
    const x = Math.max(0, Math.ceil(r.left)), y = Math.max(0, Math.ceil(r.top));
    const width = Math.min(innerWidth, Math.floor(r.right)) - x, height = Math.min(innerHeight, Math.floor(r.bottom)) - y;
    if (width <= 0 || height <= 0 || covered(r)) return hide();
    if (bounds && x === bounds.x && y === bounds.y && width === bounds.width && height === bounds.height) return;
    bounds = { x, y, width, height };
    api.layout(scope, id, bounds);
    slot.tabIndex = 0;
  }
  new ResizeObserver(update).observe(slot);
  addEventListener("resize", update);
  addEventListener("pagehide", hide);
  addEventListener("pageshow", update);
  document.addEventListener("visibilitychange", update);
  document.addEventListener("beforetoggle", (e) => {
    if (e.newState === "open" && e.target.matches("[popover], dialog")) { hide(); requestAnimationFrame(update); }
  }, true);
  document.addEventListener("toggle", (e) => { if (e.target.matches("[popover], dialog")) update(); }, true);
  // Shell overlays are appended to body; don't observe the streaming conversation or editor subtrees.
  const changes = new MutationObserver(update);
  const attrs = { attributes: true, attributeFilter: ["class", "style", "hidden", "open"] };
  for (let node = slot; node; node = node.parentElement) changes.observe(node, attrs);
  function overlays() {
    for (const node of $$("body > :not(.app), #userMenu")) changes.observe(node, attrs);
    update();
  }
  new MutationObserver(overlays).observe(document.body, { childList: true });
  overlays();
  return (nextScope, nextId) => {
    if (scope !== nextScope || id !== nextId) hide();
    scope = nextScope;
    id = nextId;
    update();
  };
}

export function browserPanel(body, reveal) {
  if (!api) return null;
  const el = document.createElement("section");
  el.className = "browser-panel";
  el.hidden = true;
  el.setAttribute("aria-label", "内置浏览器");
  el.innerHTML = `<div class="browser-strip"><div class="browser-tabs" role="tablist" aria-label="网页标签"></div>
      ${button("new", "新建标签页", icon('<path d="M5 12h14M12 5v14"/>'))}</div>
    <div class="browser-bar">
      ${button("back", "后退", icon('<path d="M20 12H4m7-7-7 7 7 7"/>'))}
      ${button("forward", "前进", icon('<path d="M4 12h16m-7-7 7 7-7 7"/>'))}
      ${button("reload", "刷新", RELOAD)}
      <input type="text" class="browser-address" aria-label="地址栏" placeholder="输入网址，按 Enter 打开" autocomplete="off" spellcheck="false" dir="ltr">
      ${button("external", "在系统浏览器中打开", EXTERNAL)}
      ${button("fullscreen", "全屏显示", EXPAND)}
    </div>
    <div class="browser-notice" role="status"></div>
    <div class="browser-viewport"><div class="browser-blank">${BROWSER_ICON}<strong>打开网页</strong>
      <span>在地址栏输入网址，按 Enter 打开。<br>你可以让 Claude 浏览网页，也可以直接点击网页接手操作。</span></div></div>`;
  body.append(el);
  const tabs = $(".browser-tabs", el), address = $(".browser-address", el), notice = $(".browser-notice", el);
  const back = $("[data-browser=back]", el), forward = $("[data-browser=forward]", el), reload = $("[data-browser=reload]", el);
  const external = $("[data-browser=external]", el), fullscreen = $("[data-browser=fullscreen]", el);
  external.disabled = true;
  fullscreen.setAttribute("aria-pressed", "false");
  const blank = $(".browser-blank", el), viewport = $(".browser-viewport", el);
  const place = nativeViewport(viewport);
  let scope = "", active = null, editing = false, error = "", request = 0;
  const currentURL = () => active?.url && active.url !== "about:blank" ? active.url : "";
  const focusAddress = () => { address.focus({ preventScroll: true }); address.select(); };
  function layout() {
    place(scope, !el.hidden && !active?.error && currentURL() ? active.id : null);
  }
  function exitFullscreen() {
    if (document.fullscreenElement === el) return document.exitFullscreen();
  }
  document.addEventListener("keydown", (e) => {
    if (document.fullscreenElement !== el || e.key !== "Escape" || e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    exitFullscreen().catch(() => {});
  }, true);
  el.addEventListener("fullscreenchange", () => {
    const full = document.fullscreenElement === el;
    fullscreen.innerHTML = full ? RESTORE : EXPAND;
    fullscreen.title = full ? "退出全屏（Esc）" : "全屏显示";
    fullscreen.setAttribute("aria-label", full ? "退出全屏" : "全屏显示");
    fullscreen.setAttribute("aria-pressed", String(full));
    layout();
  });
  fullscreen.onclick = async (e) => {
    if (!e.isTrusted) return;
    try {
      if (document.fullscreenElement === el) await exitFullscreen();
      else await el.requestFullscreen();
    } catch { error = "无法切换全屏，请重试。"; message(); }
  };
  external.onclick = async (e) => {
    // Use the selected tab's address, never an unsubmitted edit in the URL field.
    const url = currentURL();
    if (!e.isTrusted || !/^https?:\/\//i.test(url)) return;
    try { await window.cpd.openExternal(url); }
    catch { if (url === currentURL()) { error = "无法打开系统浏览器，请检查默认浏览器设置。"; message(); } }
  };
  function message() {
    const problem = error || active?.error;
    notice.classList.toggle("error", Boolean(problem));
    notice.textContent = problem || (active?.loading ? "正在加载…" : "");
  }
  async function run(action, value) {
    const seq = ++request;
    error = "";
    message();
    let result;
    try { result = await api.action(scope, action, value); }
    catch (e) { result = { error: e.message || "浏览器暂时不可用" }; }
    if (seq !== request || !scope || !result?.error) return;
    error = result.error;
    message();
  }
  function makeTab(id) {
    const tab = document.createElement("div");
    tab.className = "browser-tab";
    tab.setAttribute("role", "tab");
    tab.innerHTML = `<span></span>${button("close", "关闭标签页", CLOSE_ICON)}`;
    tab.onclick = (e) => run(e.target.closest("[data-browser=close]") ? "close" : "select", id);
    tab.onauxclick = (e) => { if (e.button === 1) run("close", id); };
    tab.onkeydown = (e) => {
      if (e.target !== tab) return;
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); run("select", id); }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const next = e.key === "ArrowLeft" ? tab.previousElementSibling || tabs.lastElementChild : tab.nextElementSibling || tabs.firstElementChild;
        next.focus();
        next.click();
      }
    };
    return tab;
  }
  const nodes = new Map();
  function render(state) {
    const previous = active;
    active = state.tabs.find((t) => t.id === state.active) || null;
    const changed = previous?.id !== active?.id;
    if (changed) { editing = false; ++request; }
    if (changed || previous?.url !== active?.url) error = "";
    if (!editing && address.value !== currentURL()) address.value = currentURL();
    // Keep the tab buttons (and keyboard focus) through title and loading updates. Never parse page text as HTML.
    for (const [id, node] of nodes) {
      if (!state.tabs.some((t) => t.id === id)) { node.remove(); nodes.delete(id); }
    }
    state.tabs.forEach((t, i) => {
      if (!nodes.has(t.id)) nodes.set(t.id, makeTab(t.id));
      const tab = nodes.get(t.id);
      if (tabs.children[i] !== tab) tabs.insertBefore(tab, tabs.children[i] || null);
      tab.tabIndex = t === active ? 0 : -1;
      tab.setAttribute("aria-selected", String(t === active));
      tab.classList.toggle("loading", Boolean(t.loading));
      tab.title = [t.title, t.url].filter(Boolean).join("\n");
      $("span", tab).textContent = t.title || (t.url !== "about:blank" && t.url) || "新标签页";
    });
    if (changed) nodes.get(active?.id)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    back.disabled = !state.canBack;
    forward.disabled = !state.canForward;
    external.disabled = !currentURL();
    reload.disabled = !currentURL() && !active?.loading;
    reload.title = active?.loading ? "停止加载" : "刷新";
    reload.setAttribute("aria-label", reload.title);
    reload.innerHTML = active?.loading ? CLOSE_ICON : RELOAD;
    blank.hidden = Boolean(currentURL() || active?.loading);
    message();
    layout();
  }
  tabs.addEventListener("wheel", (e) => {
    if (!e.deltaX && tabs.scrollWidth > tabs.clientWidth) { e.preventDefault(); tabs.scrollLeft += e.deltaY; }
  }, { passive: false });
  $("[data-browser=new]", el).onclick = () => { run("new", ""); focusAddress(); };
  back.onclick = () => run("back");
  forward.onclick = () => run("forward");
  reload.onclick = () => run(active?.loading ? "stop" : "reload");
  el.addEventListener("keydown", (e) => {
    if (e.altKey || e.shiftKey || e.isComposing) return;
    const key = e.key.toLowerCase();
    if (key !== "f5" && !(e.ctrlKey && ["r", "l", "t", "w"].includes(key))) return;
    e.preventDefault();
    if (e.repeat) return;
    if (key === "r" || key === "f5") run("reload");
    else if (key === "l") focusAddress();
    else if (key === "t") { run("new", ""); focusAddress(); }
    else if (active) run("close", active.id);
  });
  // A click lands directly in the native view. Tab from the address bar can enter it too.
  viewport.onfocus = () => { if (viewport.tabIndex === 0) run("focus"); };
  address.oninput = () => { editing = true; error = ""; message(); };
  function resetAddress() {
    editing = false;
    error = "";
    address.value = currentURL();
    message();
  }
  address.onblur = () => { if (editing) resetAddress(); };
  address.onkeydown = (e) => {
    if (e.isComposing) return;
    if (e.key === "Escape") {
      resetAddress();
      address.select();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const url = addressURL(address.value);
      if (!url) { error = "请输入有效的 HTTP 或 HTTPS 网址"; message(); return; }
      editing = false;
      address.value = url;
      run("navigate", url);
    }
  };
  const unsubscribe = api.subscribe((state) => {
    if (!scope || state.scope !== scope) return;
    render(state);
    if (state.reveal) reveal();
    if (state.focusAddress && !el.hidden) focusAddress();
  });
  addEventListener("pagehide", (e) => { if (!e.persisted) unsubscribe(); });
  return {
    get scope() { return scope; },
    watch(next) {
      if (next === scope) return;
      exitFullscreen()?.catch(() => {});
      scope = next;
      editing = false;
      error = "";
      render({ tabs: [], active: null });
      run("watch");
    },
    setShown(on) {
      if (!on) exitFullscreen()?.catch(() => {});
      el.hidden = !on;
      if (on) nodes.get(active?.id)?.scrollIntoView({ block: "nearest", inline: "nearest" });
      layout();
    },
    focusAddress,
  };
}
