// Local policy for the optional adaptive mode. No classification request, no
// change to user-selected fixed efforts. Ignore tool logs and injected reminders.
export function initialEffort(blocks) {
  const prompt = blocks.find(b => b.type === 'text' && !/^<(?:system-reminder|task-notification|peer-message)\b/.test(b.text))?.text?.trim() || '';
  if (prompt.length > 1200 || /架构|重构|迁移|并发|竞态|死锁|内存泄漏|审计|排查|复杂|安全性|算法|\b(?:architecture|refactor|migration|concurrency|race condition|deadlock|debug|audit|algorithm)\b/i.test(prompt)) return 'xhigh';
  if (blocks.some(b => b.type === 'image' || b.type === 'document')) return 'high';
  if (prompt.length < 100 && /^(?:你好[！!。]?\s*$|谢谢[！!。]?\s*$|翻译|润色|查一下版本|列出文件|what version|translate\b|hello[! .]*$|thanks[! .]*$)/i.test(prompt)) return 'medium';
  return 'high';
}

// Only escalate, at most twice in a turn. A failed parallel batch counts once.
export function afterTools(policy, edited, results) {
  policy.rounds++;
  policy.failures = results.some(r => r.is_error) ? policy.failures + 1 : 0;
  if (policy.failures >= 2 || policy.rounds >= 8) policy.level = 'xhigh';
  else if (policy.level === 'medium' && (policy.failures || policy.rounds >= 2 || edited)) policy.level = 'high';
}

// Under pressure, constrain only new re-readable output. Keep the cached prefix,
// tool call/result pairs, original images and encrypted Responses history intact.
const LOG_TOOLS = new Set(['Bash', 'BashOutput', 'Grep', 'Glob', 'Processes', 'WebFetch', 'WebSearch', 'REPL']);
export function outputCap(tool, configured, used, threshold) {
  if (!(threshold > 0) || !LOG_TOOLS.has(tool)) return configured;
  const pressure = used / threshold;
  return Math.min(configured, pressure >= 0.85 ? 12000 : pressure >= 0.65 ? 32000 : Infinity);
}

export const REVIEW_NOTE = '<system-reminder>Before reporting completion, review the changes from this task for correctness and unintended edits. Verify the outcome with the smallest relevant check when safe and permitted. Reuse checks already run. Do not start a deployment or any other external action just to verify. If a check fails or is unavailable, report it accurately.</system-reminder>';
