// One panel per workbench. A hidden tab keeps both its shell and its scrollback;
// only closing the tab (or the document) releases the private desktop channel.
import { Terminal, FitAddon, Unicode11Addon, WebLinksAddon } from "../vendor/xterm.js";
import { $, copyText } from "./util.js";
import { CLOSE_ICON } from "./dock-util.js";

const svg = (d) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
const TERM = svg("m4 6 6 6-6 6M12 18h8"), PLUS = svg("M12 5v14M5 12h14"), UP = svg("m6 15 6-6 6 6");
const TRASH = svg("M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7");
const light = {
  background: "#fbfaf8", foreground: "#1f1d1a", cursor: "#1f1d1a", cursorAccent: "#fbfaf8", selectionBackground: "#c9644240",
  black: "#1f1d1a", red: "#c4352b", green: "#2b7d3a", yellow: "#946200", blue: "#2160c4", magenta: "#a03ca0", cyan: "#0e7c86", white: "#59544e",
  brightBlack: "#77716a", brightRed: "#d6463b", brightGreen: "#338342", brightYellow: "#9d6800", brightBlue: "#2f74de", brightMagenta: "#b84cb8", brightCyan: "#117d88", brightWhite: "#3e3a35",
};
const dark = {
  background: "#1a1917", foreground: "#ece9e3", cursor: "#ece9e3", cursorAccent: "#1a1917", selectionBackground: "#d9805f59",
  black: "#3a3833", red: "#f0786d", green: "#8fcf7e", yellow: "#e9c46a", blue: "#6aaaf0", magenta: "#cf8be0", cyan: "#5fc4cc", white: "#d2cdc5",
  brightBlack: "#908a81", brightRed: "#ff958a", brightGreen: "#a8e096", brightYellow: "#f4d58a", brightBlue: "#8cc0ff", brightMagenta: "#e0a6ee", brightCyan: "#7fd8df", brightWhite: "#f6f3ee",
};
const theme = () => document.documentElement.dataset.theme === "dark" ? dark : light;
const screens = new Set();
new MutationObserver(() => {
  for (const term of screens) term.options.theme = theme();
}).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

function startScreen(pane, cwd, ended) {
  const host = $(".term-host", pane);
  const term = new Terminal({
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono").trim(),
    fontSize: 13, lineHeight: 1.2, cursorBlink: true, scrollback: 5000, theme: theme(), allowProposedApi: true,
    windowsPty: { backend: "conpty" },
    // links a program prints as OSC 8: Ctrl+click opens http(s) in the browser, like the plain ones
    linkHandler: { activate: (event, url) => { if (event.ctrlKey && /^https?:\/\//i.test(url)) window.cpd.openExternal(url); } },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  term.loadAddon(new WebLinksAddon((event, url) => {
    if (event.ctrlKey && /^https?:\/\//i.test(url)) window.cpd.openExternal(url);
  }));
  term.attachCustomKeyEventHandler((e) => {
    if (e.type !== "keydown" || !e.ctrlKey || e.altKey) return true;
    const key = e.key.toLowerCase();
    if (key === "c" && term.hasSelection()) {
      e.preventDefault();
      copyText(term.getSelection(), "选中的文字");
      term.clearSelection();
      return false;
    }
    return key !== "v"; // let the browser's paste event reach xterm; plain Ctrl+C interrupts
  });
  term.open(host);
  screens.add(term);
  fit.fit();
  let frame = 0, disposed = false;
  const channel = window.cpd.openProjectTerminal(cwd, term.cols, term.rows, (msg) => {
    if (disposed) return;
    if (msg.type === "data") term.write(msg.data, () => channel.ack(msg.data.length));
    else {
      term.options.disableStdin = true;
      term.options.cursorBlink = false;
      ended(msg.error, msg.code);
    }
  });
  if (!channel) ended("请点击新建终端或使用快捷键打开终端。");
  term.onData((data) => channel?.write(data));
  term.onResize(({ cols, rows }) => channel?.resize(cols, rows));
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => { if (host.clientWidth && host.clientHeight) fit.fit(); });
  });
  observer.observe(host);
  return {
    focus() { term.focus(); },
    dispose() {
      disposed = true;
      observer.disconnect();
      cancelAnimationFrame(frame);
      channel?.close();
      screens.delete(term);
      term.dispose();
    },
  };
}

export function terminalPanel(cwd, changed) {
  const el = document.createElement("section");
  el.className = "wb-panel";
  el.setAttribute("aria-label", "终端");
  el.innerHTML = `<div class="wb-pbar">
    <div class="wb-ptabs" role="tablist" aria-label="终端标签"></div>
    <button type="button" class="icon-btn" data-p="new" title="新建终端（Ctrl+Shift+\`）" aria-label="新建终端">${PLUS}</button>
    <span class="wb-gap"></span>
    <button type="button" class="icon-btn" data-p="max" title="最大化终端" aria-label="最大化终端">${UP}</button>
    <button type="button" class="icon-btn" data-p="hide" title="隐藏终端，保留进程（Ctrl+\`）" aria-label="隐藏终端">${CLOSE_ICON}</button>
  </div><div class="wb-pbody"></div>`;
  const tabs = $(".wb-ptabs", el), body = $(".wb-pbody", el), max = $("[data-p=max]", el);
  const items = [];
  let active = null, open = false, maximized = false, sequence = 0;

  tabs.addEventListener("wheel", (e) => {
    if (!e.deltaX && tabs.scrollWidth > tabs.clientWidth) {
      e.preventDefault();
      tabs.scrollLeft += e.deltaY;
    }
  }, { passive: false });
  function setMaximized(value) {
    maximized = value;
    max.title = maximized ? "还原终端" : "最大化终端";
    max.setAttribute("aria-label", max.title);
    changed();
  }
  function show(item) {
    active = item;
    open = true;
    for (const t of items) {
      t.pane.hidden = t !== active;
      t.tab.classList.toggle("active", t === active);
      t.tab.setAttribute("aria-selected", String(t === active));
      t.tab.tabIndex = t === active ? 0 : -1;
    }
    changed();
    item.tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    item.screen?.focus();
  }
  function hide() {
    open = false;
    setMaximized(false);
  }
  function close(item) {
    const index = items.indexOf(item);
    items.splice(index, 1);
    item.screen.dispose();
    item.tab.remove();
    item.pane.remove();
    if (item !== active) return;
    active = null;
    if (items.length) show(items[Math.min(index, items.length - 1)]); else hide();
  }
  function start(item) {
    item.screen?.dispose();
    item.tab.classList.remove("ended");
    item.pane.innerHTML = '<div class="term-notes" role="status"></div><div class="term-host"></div>';
    item.screen = startScreen(item.pane, cwd, (error, code) => {
      item.tab.classList.add("ended");
      const note = $(".term-notes", item.pane);
      note.className += ` term-note ${error ? "err" : "info"}`;
      note.textContent = error || `进程已结束${code != null ? `（退出码 ${code}）` : ""}`;
      const restart = document.createElement("button");
      restart.className = "button secondary small";
      restart.dataset.p = "restart";
      restart.textContent = error ? "重试" : "重新启动";
      restart.onclick = (event) => { if (event.isTrusted) start(item); };
      note.append(restart);
    });
    item.screen.focus();
  }
  function create() {
    const tab = document.createElement("div"), pane = document.createElement("div");
    const item = { tab, pane, screen: null };
    const label = ++sequence === 1 ? "PowerShell" : `PowerShell ${sequence}`;
    tab.className = "wb-tab";
    tab.setAttribute("role", "tab");
    tab.title = `${label}\n${cwd}`;
    tab.innerHTML = `${TERM}<span class="wb-tab-label">${label}</span><button type="button" class="wb-tab-x" aria-label="结束终端" title="结束终端及其进程">${TRASH}</button>`;
    tab.onclick = (e) => e.target.closest(".wb-tab-x") ? close(item) : show(item);
    tab.onauxclick = (e) => { if (e.button === 1) close(item); };
    tab.onkeydown = (e) => {
      if (e.target !== tab) return;
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); show(item); }
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        const next = items[(items.indexOf(item) + (e.key === "ArrowRight" ? 1 : -1) + items.length) % items.length];
        show(next);
        next.tab.focus();
      }
    };
    pane.className = "dock-pane term";
    items.push(item);
    tabs.append(tab);
    body.append(pane);
    show(item);
    start(item);
  }
  $("[data-p=new]", el).onclick = (event) => { if (event.isTrusted) create(); };
  $("[data-p=hide]", el).onclick = hide;
  max.onclick = () => {
    setMaximized(!maximized);
    active.screen.focus();
  };
  return {
    el, create, hide,
    get open() { return open; },
    get maximized() { return maximized; },
    get focused() { return el.contains(document.activeElement); },
    show() { if (active) show(active); else create(); },
    focus() { active?.screen.focus(); },
    restore() { if (maximized) setMaximized(false); },
  };
}
