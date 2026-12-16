// A disclosure of the main model's last request, updated by the session's existing status stream.
import { modal } from "./dialogs.js";
import { $, esc, fmtTime, fmtUsd } from "./util.js";

const reasons = {
  responses_unavailable: "Responses 不可用，已改用兼容协议",
  unsupported_effort: "上游不支持指定档位，已改用默认设置",
  upstream_effort: "上游回报与发送档位不同",
  replay_rejected: "上游拒绝加密历史，已省略后重试",
  patch_as_function: "上游要求使用函数形式的补丁工具",
};
const count = (n) => Number.isFinite(n) ? n.toLocaleString("zh-CN") : "未知";
const modelName = (provider, id) => id && provider ? `${provider}/${id}` : id;
const effort = (v) => v === "adaptive" ? "adaptive（智能）" : v;
const row = (label, value) => `<dt>${label}</dt><dd>${esc(value || "未知")}</dd>`;
const group = (title, rows) => `<section><h3>${title}</h3><dl>${rows.join("")}</dl></section>`;

function details(s) {
  const { lastTransport: last, context: ctx, taskBudget: budget } = s;
  const groups = [group("当前选择", [
    row("模型", modelName(s.provider, s.modelId) || s.model),
    row("档位", effort(s.selectedEffort)),
  ]), group("上下文（token）", [
    row("已用（估算） / 窗口", `${count(ctx?.used)} / ${count(ctx?.window)}`),
    row("自动压缩阈值", count(ctx?.compactAt)),
  ])];
  if (last) {
    groups.push(group("上一次主请求", [
      row("请求模型", modelName(last.provider, last.model)),
      row("上游回报模型", last.reportedModel || "未回报"),
      row("协议", last.protocol),
      row("选定模式", effort(last.selected)),
      row("发送档位", effort(last.sent) || (last.protocol === "openai" ? "未知" : "未指定")),
      row("上游回报档位", effort(last.effective) || "未回报"),
      row("回退原因", Object.hasOwn(reasons, last.fallback) ? reasons[last.fallback] : last.fallback || "无"),
      row("耗时", Number.isFinite(last.durationMs) ? `${count(last.durationMs)} ms` : null),
    ]), group("上次主请求用量（token）", [
      row("输入（未缓存）", count(last.inputTokens)),
      row("缓存读取", count(last.cacheReadTokens)),
      row("输出", count(last.outputTokens)),
      row("推理", count(last.reasoning)),
    ]));
  } else {
    groups.push('<div class="muted">暂无主请求记录</div>');
  }
  const task = [];
  if (Number.isFinite(budget?.remainingUsd)) task.push(row("剩余预算（估算）", fmtUsd(budget.remainingUsd)));
  if (budget?.deadline) task.push(row("截止时间", fmtTime(budget.deadline)));
  if (task.length) groups.push(group("长任务", task));
  if (s.canContinue) groups.push('<div class="muted">有未完成的长任务。发送「继续」沿用剩余预算和截止时间，不会自动执行。</div>');
  return groups.join("");
}

export function modelStatus(button, current) {
  let panel, shown;
  function update() {
    if (!panel) return;
    const html = details(current());
    if (html === shown) return;
    $(".model-status", panel.el).innerHTML = html;
    shown = html;
  }
  function open() {
    if (panel) return;
    panel = modal({ title: "模型状态", body: '<div class="model-status"></div>', onClose() {
      panel = shown = null;
      button.focus({ preventScroll: true });
    } });
    update();
    $("[data-close]", panel.el).focus();
  }
  button.addEventListener("click", open);
  return { update, dispose() { button.removeEventListener("click", open); panel?.close(); } };
}
