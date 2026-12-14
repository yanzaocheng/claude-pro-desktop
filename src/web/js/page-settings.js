// 设置: the settings files (settings.json of the data folder and of the projects).

import { esc, api, toast, fail, shortPath, fmtTime, fmtBytes, $, $$ } from "./util.js";
import { page } from "./view.js";
import { modal } from "./dialogs.js";
import { mountUpdates } from "./updates.js";

const CHOICES = { effort: ["auto", "low", "medium", "high", "xhigh", "max", "ultra"], promptCacheTtl: ["5m", "1h"], subagentPromptCacheTtl: ["5m", "1h"] };
// The settings' descriptions in Chinese (the terminal's /config has them in English, in config.js)
const ZH = {
  model: "默认模型，写成 供应商/模型（如 deepseek/deepseek-v4-pro）或 opus、sonnet。没设置时：连了 Claude 就用 opus，否则用第一个连接的供应商的模型。会话里的 /model 和 --model 会覆盖它",
  effort: "推理强度：auto、low、medium、high、xhigh、max、ultra（按模型支持的挡位生效）。会话里切换的思考强度会覆盖它",
  decisionModel: "决策模型，写成 供应商/模型（如 7bit/claude-fable-5-2）：会话照常用自己的模型干活，Plan、architect（关键架构决策）、reviewer（完成后审查）这三个子 agent 用它。留空或 off：不启用（没有 architect 和 reviewer，Plan 用会话模型）。改动在新会话或重启后生效",
  promptCacheTtl: "主对话的提示词缓存时长：5m 或 1h",
  subagentPromptCacheTtl: "子 agent、压缩和辅助请求的提示词缓存时长：5m 或 1h",
  persistentBudgetUsd: "只用于 persistent 模式：单轮估算费用达到多少美元后，在下一步前暂停。已发出的请求仍可超出预算，不是账单硬上限。",
  cleanupPeriodDays: "会话最后一次使用后保留多少天（之后连同运行记录一起删除，和 Claude Code 一样；至少 1 天，想长期保留可以填 3650）",
  CLAUDE_PRO_MACHINE_NAME: "这台电脑在其他电脑的会话里显示的名字（如 公司、家里；默认是主机名）",
  CLAUDE_PRO_PYTHON: "REPL 工具用的 Python（默认：Windows 上 python，其他系统 python3）",
};
const SCOPE_NAMES = { user: "用户（所有项目）", project: "项目（随仓库提交）", local: "项目本地（不提交）" };

export async function projectsSelect(id, selected, { allLabel = "只看用户级" } = {}) {
  let list = [];
  try { list = (await api("/api/projects")).projects; } catch { /* only the user's */ }
  return `<select id="${id}"><option value="">${esc(allLabel)}</option>${list.map((p) => `<option value="${esc(p.cwd)}"${p.cwd === selected ? " selected" : ""}>${esc(shortPath(p.cwd))}</option>`).join("")}</select>`;
}

export async function settings() {
  const project = sessionStorage.getItem("settingsProject") || "";
  const el = page(`<h1>设置</h1><section class="panel panel-pad update-card" id="updateCard" aria-labelledby="updateTitle"></section>
      <p class="sub">以下改动对新会话生效；已经开着的会话大多要重新打开才会读到</p>
      <div class="toolbar"><span class="muted" style="font-size:13px">项目：</span><select id="proj" disabled><option>正在加载…</option></select><input type="search" id="q" placeholder="筛选设置…"></div><div id="body"><div class="empty">正在加载…</div></div>`);
  mountUpdates($("#updateCard", el));
  const projects = await projectsSelect("proj", project);
  if (!el.isConnected) return;
  $("#proj", el).outerHTML = projects;
  $("#proj", el).addEventListener("change", (e) => { sessionStorage.setItem("settingsProject", e.target.value); settings(); });
  let s;
  try { s = await api(`/api/settings${project ? `?project=${encodeURIComponent(project)}` : ""}`); } catch (e) { $("#body", el).innerHTML = `<div class="empty">加载失败：${esc(e.message)}</div>`; return; }
  const sourceName = (src) => {
    if (src === "default") return "默认值";
    if (src === "process environment") return "进程环境变量";
    if (/flag$/.test(src)) return "命令行参数";
    for (const [scope, file] of Object.entries(s.files)) if (file === src) return SCOPE_NAMES[scope];
    return src;
  };
  const row = (e) => {
    const scopes = e.userOnly || !s.project ? ["user"] : ["user", "project", "local"];
    const set = Object.entries(e.scopes).filter(([, v]) => v != null);
    const input = CHOICES[e.key]
      ? `<select data-value>${CHOICES[e.key].map((c) => `<option${String(e.value) === c ? " selected" : ""}>${c}</option>`).join("")}${e.value == null || CHOICES[e.key].includes(String(e.value)) ? "" : `<option selected>${esc(e.value)}</option>`}</select>`
      : `<input data-value value="${esc(e.value ?? "")}" placeholder="${e.default != null ? `默认 ${esc(e.default)}` : "未设置"}">`;
    return `<div class="setting" data-key="${esc(e.key)}" data-search="${esc(`${e.key} ${e.description} ${ZH[e.key] || ""}`.toLowerCase())}"><div><div class="key">${esc(e.key)}</div><div class="desc" title="${esc(e.description || "")}">${esc(ZH[e.key] || e.description || "")}</div></div>
        <div><div class="now">当前：<strong class="mono">${e.value == null || e.value === "" ? "（未设置）" : esc(e.value)}</strong> <span class="pill${e.source === "default" ? "" : " accent"}">${esc(sourceName(e.source))}</span>
          ${(s.project ? set : []).map(([scope, v]) => `<span class="pill" title="${esc(s.files[scope])}">${esc(SCOPE_NAMES[scope])}：${esc(v)}</span>`).join(" ")}</div>
        <div class="row">${input}<select data-scope>${scopes.map((sc) => `<option value="${sc}">${esc(SCOPE_NAMES[sc])}</option>`).join("")}</select><button class="button small" data-save>保存</button>${set.length ? '<button class="button secondary small" data-unset>恢复默认</button>' : ""}</div></div></div>`;
  };
  const basic = s.entries.filter((e) => e.basic), advanced = s.entries.filter((e) => !e.basic);
  $("#body", el).innerHTML = `${s.remembered?.model || s.remembered?.effort ? `<div class="panel panel-pad" style="margin-bottom:14px">会话里切换后记住的模型、思考强度会覆盖下面的 model、effort：<strong class="mono">${esc([s.remembered.model, s.remembered.effort].filter(Boolean).join(" · "))}</strong> <button class="button secondary small" id="forget">清除记住的选择</button></div>` : ""}
      <div class="section-head"><h2>常用设置</h2></div><div class="panel">${basic.map(row).join("")}</div>
      <div class="section-head"><div><h2>高级设置</h2><p>写在设置文件的 env 里；进程环境变量会覆盖它们</p></div></div><div class="panel">${advanced.map(row).join("")}</div>
      <div class="section-head"><div><h2>从 claude-pro 导入</h2><p>把命令行版 claude-pro 的供应商、设置、指令、技能、记忆和会话复制过来；它自己的文件不会被修改</p></div></div><div class="panel panel-pad" id="importBox"><div class="faint">正在查看…</div></div>
      <p class="faint" style="font-size:12px;margin-top:12px">设置文件：${Object.entries(s.files).map(([k, f]) => `${esc(SCOPE_NAMES[k])} <span class="mono">${esc(f)}</span>`).join(" · ")}</p>`;
  importCard($("#importBox", el));
  $("#q", el).addEventListener("input", (e) => { const q = e.target.value.toLowerCase(); $$(".setting", el).forEach((n) => n.classList.toggle("hidden", !n.dataset.search.includes(q))); });
  $("#forget", el)?.addEventListener("click", async () => { try { await api("/api/remembered", { method: "POST", body: { model: null, effort: null } }); toast("已清除"); settings(); } catch (e) { fail(e); } });
  $("#body", el).addEventListener("click", async (e) => {
    const box = e.target.closest(".setting");
    if (!box) return;
    const key = box.dataset.key;
    const scope = $("[data-scope]", box).value;
    try {
      if (e.target.closest("[data-save]")) {
        const raw = $("[data-value]", box).value;
        const value = key === "cleanupPeriodDays" ? Number(raw) : raw;
        await api("/api/settings", { method: "POST", body: { key, value, scope, project } });
        toast(`${key} 已保存`);
        settings();
      } else if (e.target.closest("[data-unset]")) {
        for (const [sc, v] of Object.entries((s.entries.find((x) => x.key === key) || {}).scopes || {})) if (v != null) await api("/api/settings", { method: "POST", body: { key, unset: true, scope: sc, project } });
        toast(`${key} 已恢复默认`);
        settings();
      }
    } catch (err) { fail(err); }
  });
}

// 从 claude-pro 导入: what ~/.claude-pro holds, and the copy of what is ticked (desktop/import.js). Nothing of this
// app's own is overwritten.
async function importCard(box) {
  let p;
  try { p = await api("/api/desktop/import"); } catch (e) { box.innerHTML = `<div class="faint">无法读取：${esc(e.message)}</div>`; return; }
  if (!p.found) { box.innerHTML = `<div class="faint">这台电脑上没有 claude-pro 的数据（${esc(p.dir)}）。</div>`; return; }
  const c = p.config;
  const parts = [
    c.providers.length || c.gateway ? `供应商 ${[...(c.gateway ? ["7bit.fun"] : []), ...c.providers].map(esc).join("、")}` : "",
    c.instructions ? "我的指令（CLAUDE.md）" : "",
    c.prompts ? `提示词 ${c.prompts} 个` : "",
    c.skills ? `技能 ${c.skills} 个` : "",
    c.agents ? `子 Agent ${c.agents} 个` : "",
    c.memories ? `${c.memories} 个项目的记忆` : "",
  ].filter(Boolean);
  box.innerHTML = `<div style="display:grid;gap:10px">
      <label class="row" style="gap:8px;align-items:flex-start"><input type="checkbox" id="impConfig" checked><span><strong>供应商与设置</strong><br><span class="faint">${parts.length ? parts.join(" · ") : "没有可导入的配置"}</span></span></label>
      <label class="row" style="gap:8px;align-items:flex-start"><input type="checkbox" id="impSessions"><span><strong>全部会话记录</strong><br><span class="faint">${p.sessions.count} 个会话，约 ${esc(p.sessions.size)}。只要其中几个？<button type="button" class="button secondary small" id="impPick" style="margin-left:6px">选择会话…</button></span></span></label>
      <div class="row"><button class="button small" id="impGo">导入</button><span class="faint mono" style="font-size:12px">${esc(p.dir)}</span></div>
      <div id="impResult" class="faint"></div></div>`;
  $("#impPick", box).addEventListener("click", (e) => { e.preventDefault(); pickSessions(); });
  $("#impGo", box).addEventListener("click", async () => {
    const config = $("#impConfig", box).checked, sessions = $("#impSessions", box).checked;
    if (!config && !sessions) return toast("请至少选一项");
    const btn = $("#impGo", box);
    btn.disabled = true;
    btn.textContent = "正在导入…";
    try {
      const { done } = await api("/api/desktop/import", { method: "POST", body: { config, sessions } });
      const said = [
        done.providers.length ? `供应商 ${done.providers.join("、")}` : "",
        done.files ? `${done.files} 个文件` : "",
        done.settings.length ? `设置 ${done.settings.join("、")}` : "",
        done.workspaces ? `${done.workspaces} 个工作区` : "",
        done.sessions ? `${done.sessions} 个会话` : "",
        done.updated ? `更新了 ${done.updated} 个会话` : "",
      ].filter(Boolean);
      $("#impResult", box).textContent = said.length ? `已导入：${said.join("，")}。同名的内容保留了本应用自己的。` : "没有新内容：本应用已经有这些了。";
      toast("导入完成");
    } catch (e) { fail(e); } finally { btn.disabled = false; btn.textContent = "导入"; }
  });
}

// 选择会话: claude-pro's conversations, newest first, to tick and import (or bring up to date) one by one.
async function pickSessions() {
  const STATE = { new: "", imported: "已导入", behind: "可更新", continued: "已在本应用继续" };
  const m = modal({
    title: "选择要导入的会话",
    sub: "来自 claude-pro；已导入但 claude-pro 里又有新内容的，会更新到最新",
    big: true,
    body: '<input id="psQ" placeholder="按标题或目录筛选…" style="width:100%;margin-bottom:10px"><div id="psList" class="faint">正在读取…</div>',
    foot: '<span id="psCount" class="faint" style="margin-right:auto"></span><button type="button" class="button secondary small" data-close>取消</button><button type="button" class="button small" id="psGo" disabled>导入所选</button>',
  });
  let list;
  try { list = (await api("/api/desktop/import/sessions")).sessions; } catch (e) { $("#psList", m.el).textContent = `无法读取：${e.message}`; return; }
  const picked = new Set();
  const key = (s) => `${s.dir}/${s.id}`;
  const draw = () => {
    const q = $("#psQ", m.el).value.trim().toLowerCase();
    const shown = list.filter((s) => !q || `${s.title} ${s.cwd || ""}`.toLowerCase().includes(q)).slice(0, 300);
    $("#psList", m.el).innerHTML = shown.length ? shown.map((s) => `<label class="row" style="gap:10px;align-items:flex-start;padding:7px 2px;border-bottom:1px solid var(--line, #eee)">
        <input type="checkbox" data-k="${esc(key(s))}"${picked.has(key(s)) ? " checked" : ""}${s.state === "imported" || s.state === "continued" ? " disabled" : ""}>
        <span style="min-width:0;flex:1"><strong>${esc(s.title)}</strong> ${STATE[s.state] ? `<span class="pill${s.state === "behind" ? " accent" : ""}">${STATE[s.state]}</span>` : ""}<br>
        <span class="faint mono" style="font-size:12px">${esc(shortPath(s.cwd || s.dir))} · ${esc(fmtTime(s.mtime))} · ${esc(fmtBytes(s.bytes))}${s.count ? ` · ${s.count} 条消息` : ""}</span></span></label>`).join("") : '<div class="faint">没有匹配的会话</div>';
    $("#psCount", m.el).textContent = `共 ${list.length} 个，已选 ${picked.size} 个`;
    $("#psGo", m.el).disabled = !picked.size;
  };
  $("#psList", m.el).addEventListener("change", (e) => {
    const k = e.target?.dataset?.k;
    if (!k) return;
    if (e.target.checked) picked.add(k); else picked.delete(k);
    $("#psCount", m.el).textContent = `共 ${list.length} 个，已选 ${picked.size} 个`;
    $("#psGo", m.el).disabled = !picked.size;
  });
  $("#psQ", m.el).addEventListener("input", draw);
  $("#psGo", m.el).addEventListener("click", async () => {
    const btn = $("#psGo", m.el);
    btn.disabled = true;
    btn.textContent = "正在导入…";
    try {
      const sessions = [...picked].map((k) => { const i = k.lastIndexOf("/"); return { dir: k.slice(0, i), id: k.slice(i + 1) }; });
      const { done } = await api("/api/desktop/import/sessions", { method: "POST", body: { sessions } });
      toast([done.copied ? `导入了 ${done.copied} 个会话` : "", done.updated ? `更新了 ${done.updated} 个` : "", done.kept ? `${done.kept} 个保持不变` : ""].filter(Boolean).join("，") || "没有变化");
      m.close();
    } catch (e) { fail(e); btn.disabled = false; btn.textContent = "导入所选"; }
  });
  draw();
}
