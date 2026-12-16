import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-provider-'));
const gatewayUrl = 'https://gateway.invalid';
process.env.CLAUDE_PRO_CONFIG_DIR = dir;
process.env.CLAUDE_PRO_GATEWAY_URL = gatewayUrl;
process.env.CLAUDE_PRO_ONLINE = '0';
const realFetch = globalThis.fetch;
const astra = { provider: '7bit', id: 'gpt-6.3-astra' };
const openai = { ...astra, provider: 'openai' };
const tool = { name: 'ApplyPatch', description: 'edit', input_schema: { type: 'object' } };
const calls = [];
let replies = [];
const mock = (...responses) => { calls.length = 0; replies = responses; };
const json = (data, status = 200, headers) => Response.json(data, { status, headers });
const error = (status, message, headers) => json({ error: { message, type: 'invalid_request_error' } }, status, headers);
const completed = (output = [], extra = {}) => json({ status: 'completed', output, ...extra });
const sse = (...events) => new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
const start = { type: 'message_start', message: { usage: { input_tokens: 100 } } };
const text = { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
const delta = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello' } };
const messagesOK = () => sse(start, text, delta, { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }, { type: 'message_stop' });
const chatOK = () => json({ choices: [{ message: { content: 'chat' }, finish_reason: 'stop' }] });
const cfg = { gatewayUrl, maxOutputTokens: 8192, maxRetries: 0, apiTimeout: 5000, sessionId: 'test-session',
  promptCachingDisabled: () => false, cacheTtl: (bucket) => bucket === 'main' ? '1h' : '5m' };
const request = (model, extra = {}) => ({ model, messages: [{ role: 'user', content: 'hello' }], ...extra });

globalThis.fetch = async (url, init) => {
  if (String(url) === `${gatewayUrl}/v1/models`) return json({ data: [
    { id: astra.id, supported_reasoning_levels: ['high', 'xhigh', 'persistent'] },
    { id: 'gpt-6.3-astra-20261202', supported_reasoning_levels: ['high', 'persistent'] },
    { id: 'gpt-6.3-astra-20261203', supported_reasoning_levels: ['medium', 'persistent'] },
  ] });
  calls.push({ url: String(url), body: JSON.parse(init.body), headers: new Headers(init.headers) });
  assert.ok(replies.length, `unexpected fetch ${url}`);
  return replies.shift();
};
after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(dir, { recursive: true, force: true });
});
const { saveGatewayLogin, loadGatewayModels } = await import('../src/providers/gateway.js');
const { saveConnection } = await import('../src/providers/providers.js');
const { timing } = await import('../src/providers/ratelimit.js');
const { streamMessage, modelRoute, modelCapabilities, cacheRefusals, buildParams, APIError, modelEffortLevels } = await import('../src/providers/api.js');
saveGatewayLogin({ url: gatewayUrl, apiKey: 'test' });
await loadGatewayModels(cfg);
const connect = (id, options = {}) => saveConnection(id, { baseUrl: 'https://provider.invalid/v1', apiKey: 'test', ...options });
connect('openai');
connect('compat', { custom: true, protocol: 'openai' });
connect('other', { preset: 'openai' });
const none = { nativeResponses: false, originalImages: false, delegation: false, persistent: false, freeformPatch: false };

test('capabilities follow the actual provider, preset, model and advertised modes', () => {
  const all = Object.fromEntries(Object.keys(none).map((k) => [k, true]));
  for (const model of [astra, openai, { ...astra, provider: 'other' }]) assert.deepEqual(modelCapabilities(model, cfg), all);
  assert.deepEqual(modelCapabilities({ id: 'gpt-5' }, cfg), { ...none, nativeResponses: true });
  assert.deepEqual(modelCapabilities({ id: 'gpt-6.3-astra-20261201' }, cfg), { ...all, persistent: false });
  for (const model of [{ ...astra, provider: 'compat' }, { id: 'claude-opus-5' }, { id: 'gpt-5:alias' }, { ...astra, provider: 'unknown' }]) {
    assert.deepEqual(modelCapabilities(model, cfg), none);
  }
});

test('native request skips SDK params, preserves trace, usage, cache, events and scoped raw replay', async () => {
  const output = [{ type: 'reasoning', encrypted_content: 'sealed', content: [{ text: 'private' }], summary: [] },
    { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c', input: 'patch' }];
  const bill = [], events = [];
  const config = { ...cfg, onCost: (n) => bill.push(n), get thinkingBudget() { throw Error('Messages-only setting'); } };
  mock(completed(output, { reasoning: { effort: 'high' }, usage: { input_tokens: 80, input_tokens_details: { cached_tokens: 30 }, output_tokens: 10 } }));
  const res = await streamMessage(config, request(astra, { system: 'sys', effort: 'ultra', tools: [tool] }), { onEvent: (e) => events.push(e.type) });
  const { body, url, headers } = calls[0];
  assert.equal(url, `${gatewayUrl}/v1/responses`);
  assert.equal(headers.get('X-Claude-Code-Session-Id'), cfg.sessionId);
  assert.equal(body.instructions, 'sys');
  assert.equal(body.tools[0].type, 'custom');
  assert.equal(body.max_output_tokens, 8192);
  assert.deepEqual(body.reasoning, { effort: 'xhigh', summary: 'auto' });
  assert.doesNotMatch(JSON.stringify(body), /cache_control|output_config|max_tokens|thinking/);
  assert.deepEqual([res.protocol, res.sentEffort, res.effectiveEffort, res.fallbackReason], ['responses', 'xhigh', 'high', 'upstream_effort']);
  assert.deepEqual([res.usage.input_tokens, res.usage.cache_read_input_tokens, res.cache.ttl, res.cache.fingerprint.effort], [50, 30, '1h', 'xhigh']);
  assert.ok(res.cache.at && res.cost > 0);
  assert.deepEqual(bill, [res.cost]);
  assert.deepEqual(events, ['block_start', 'tool_input', 'block_stop']);
  assert.doesNotMatch(JSON.stringify(res), /private/);
  const messages = [res.message, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c', content: 'ok' }] }];
  mock(error(400, 'invalid_encrypted_content'), completed(), completed(), completed(), messagesOK());
  const next = await streamMessage(cfg, { model: astra, messages });
  assert.equal(next.fallbackReason, 'replay_rejected');
  assert.deepEqual(calls[0].body.input.map((i) => i.type), ['reasoning', 'custom_tool_call', 'custom_tool_call_output']);
  assert.equal(calls[0].body.prompt_cache_key, body.prompt_cache_key);
  assert.doesNotMatch(JSON.stringify(calls[1].body), /sealed/);
  await streamMessage(cfg, { model: astra, messages });
  assert.match(JSON.stringify(calls[2].body), /sealed/);
  await streamMessage(cfg, { model: openai, messages });
  assert.deepEqual(calls[3].body.input.map((i) => i.type), ['function_call', 'function_call_output']);
  await streamMessage(cfg, { model: { id: 'claude-opus-5' }, messages });
  assert.doesNotMatch(JSON.stringify(calls.slice(3).map((c) => c.body)), /sealed|responses|custom_tool_call/);
});

test('provider-scoped legacy reasoning and mutable history are rechecked, including original images', async () => {
  const image = { type: 'image', original: true, source: { type: 'base64', media_type: 'image/png', data: 'AA==' } };
  const messages = [{ role: 'assistant', content: [ { type: 'thinking', signature: 'cgw1:local' },
    { type: 'thinking', signature: 'cgw1:foreign', origin: 'other' }, { type: 'text', text: 'one' }] }, { role: 'user', content: [image] }];
  mock(completed(), completed(), completed());
  await streamMessage(cfg, { model: astra, messages });
  assert.match(JSON.stringify(calls[0].body), /local/);
  assert.doesNotMatch(JSON.stringify(calls[0].body), /foreign/);
  assert.equal(calls[0].body.input.at(-1).content[0].detail, 'original');
  messages[0].content[2].text = 'two\ud800';
  await streamMessage(cfg, { model: openai, messages });
  assert.doesNotMatch(JSON.stringify(calls[1].body), /local|foreign/);
  assert.equal(calls[1].body.input[0].content[0].text, 'two�');
  await streamMessage(cfg, { model: { id: 'gpt-5' }, messages });
  assert.doesNotMatch(JSON.stringify(calls[2].body), /original/);
  assert.equal(image.original, true);
});

test('Responses SSE respects terminal items, refuses late replay downgrade and learns native token caps', async () => {
  const model = { id: 'gpt-5.2' };
  const item = { type: 'message', phase: 'commentary', content: [{ type: 'output_text', text: 'ok' }] };
  const partial = { type: 'response.output_text.delta', output_index: 0, delta: 'ok' };
  mock(error(400, 'max_output_tokens: 8192 > 2048'),
    sse(partial, { type: 'response.output_item.done', item }, { type: 'response.completed', response: { output: [item] } }),
    sse(partial, { type: 'error', code: 'invalid_encrypted_content' }));
  const events = [];
  const result = await streamMessage(cfg, request(model), { onEvent: (ev) => events.push(ev.type) });
  assert.deepEqual(events, ['block_start', 'text', 'block_stop']);
  assert.equal(result.stopReason, 'commentary');
  assert.equal(calls[1].body.max_output_tokens, 2048);
  await assert.rejects(streamMessage(cfg, request(model)), { status: 400 });
  assert.equal(calls[2].body.max_output_tokens, 2048);
  assert.equal(calls.length, 3);
});

test('persistent uses the right wire format and cannot fall back to legacy', async () => {
  mock(completed(), error(404, 'missing endpoint'));
  const result = await streamMessage(cfg, request(astra, { effort: 'persistent' }));
  assert.equal(result.sentEffort, 'xhigh');
  assert.deepEqual(calls[0].body.reasoning, { effort: 'xhigh', summary: 'auto' });
  assert.equal(result.selectedEffort, 'persistent');
  assert.equal(result.effectiveEffort, null);
  assert.ok(!calls[0].body.tools?.some(t => t.type === 'clock'));
  await assert.rejects(streamMessage(cfg, request(openai, { effort: 'persistent' })), { status: 404 });
  assert.equal(calls[1].body.reasoning.experimental.persistent.deadline, '24h');
  assert.equal(calls[1].body.tools.at(-1).type, 'clock');
  assert.equal(modelCapabilities(openai, cfg).nativeResponses, true);
  await assert.rejects(streamMessage(cfg, request({ ...astra, provider: 'compat' }, { effort: 'persistent' })), APIError);
  assert.equal(calls.length, 2);
});

test('gateway long tasks use only an advertised high effort and never send disabled', async () => {
  const highOnly = { ...astra, id: 'gpt-6.3-astra-20261202' };
  const insufficient = { ...astra, id: 'gpt-6.3-astra-20261203' };
  mock(completed(), error(400, 'reasoning unsupported'));
  const r = await streamMessage(cfg, request(highOnly, { effort: 'persistent' }));
  assert.equal(r.sentEffort, 'high');
  assert.equal(calls[0].body.reasoning.effort, 'high');
  assert.equal(modelCapabilities(insufficient, cfg).persistent, false);
  await assert.rejects(streamMessage(cfg, request(insufficient, { effort: 'persistent' })), APIError);
  await assert.rejects(streamMessage(cfg, request(astra, { effort: 'persistent' })), { status: 400 });
  assert.equal(calls.length, 2);
});

test('Astra reports what the server returned, including zero counts and differences at completion', async () => {
  mock(sse({ type: 'response.created', response: { reasoning: { effort: 'xhigh' } } },
    { type: 'response.completed', response: { model: 'reported-astra', reasoning: { effort: 'high' },
      usage: { input_tokens: 31, input_tokens_details: { cached_tokens: 20 }, output_tokens: 6, output_tokens_details: { reasoning_tokens: 0 } } } }),
    completed(), error(404, 'missing endpoint'));
  const r = await streamMessage(cfg, request(astra, { effort: 'ultra', tools: [tool] }));
  assert.equal(calls[0].body.parallel_tool_calls, true);
  assert.equal(r.reportedModel, 'reported-astra');
  assert.deepEqual([r.selectedEffort, r.sentEffort, r.effectiveEffort, r.fallbackReason], ['ultra', 'xhigh', 'high', 'upstream_effort']);
  assert.equal(r.usage.reasoning_tokens, 0);
  assert.deepEqual(r.reportedUsage, { inputTokens: 11, cacheReadTokens: 20, outputTokens: 6 });
  const missing = await streamMessage(cfg, request(astra, { effort: 'high' }));
  assert.equal(missing.reportedModel, null);
  assert.equal(missing.effectiveEffort, null);
  assert.equal(missing.usage.reasoning_tokens, null);
  assert.deepEqual(missing.reportedUsage, { inputTokens: null, cacheReadTokens: null, outputTokens: null });
  await assert.rejects(streamMessage(cfg, request(astra, { effort: 'persistent' })), { status: 404 });
  assert.equal(calls.length, 3);
  assert.equal(modelCapabilities(astra, cfg).persistent, true);
});

test('adaptive is session-only; actual calls escalate on repeated failures, reset on a new request, and respect fixed levels', async () => {
  const { Agent } = await import('../src/core/agent.js');
  const { effortChoices, effortMenu, shownEffort } = await import('../src/providers/choices.js');
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig({ cwd: dir, flags: { model: '7bit/gpt-6.3-astra', effort: 'adaptive' } });
  const choices = await effortChoices(config, { cached: true });
  assert.equal(shownEffort(config), 'adaptive');
  assert.ok(effortMenu(choices, 'adaptive').find(o => o.current)?.description.includes('智能'));
  assert.ok(!modelEffortLevels(astra, config).includes('adaptive'));
  const agent = new Agent({ config, cwd: dir, model: () => config.model, systemPrompt: 'test', io: {},
    tools: [{ name: 'Probe', input_schema: { type: 'object' }, call: async () => ({ isError: true, content: 'failed' }) }] });
  const call = id => completed([{ type: 'function_call', name: 'Probe', call_id: id, arguments: '{}' }]);
  const answer = () => completed([{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
    { model: astra.id, usage: { input_tokens: 200, input_tokens_details: { cached_tokens: 140 }, output_tokens: 12,
      output_tokens_details: { reasoning_tokens: 5 } } });
  mock(call('a'), call('b'), answer(), answer(), answer(), answer());
  await agent.run('看看这个项目');
  assert.deepEqual(calls.map(c => c.body.reasoning.effort), ['high', 'high', 'xhigh']);
  const m = agent.lastTransport;
  assert.deepEqual([m.selected, m.sent, m.effective, m.reportedModel, m.inputTokens, m.cacheReadTokens, m.outputTokens, m.reasoning],
    ['adaptive', 'xhigh', null, astra.id, 60, 140, 12, 5]);
  await agent.run('再看看');
  await agent.run('排查并发问题');
  config.effortOverride = 'high';
  await agent.run('排查死锁');
  assert.deepEqual(calls.slice(3).map(c => c.body.reasoning.effort), ['high', 'xhigh', 'high']);
  agent.resetConversation();
  assert.equal(agent.lastTransport, null);
});

test('persistent turns share a stable system prefix and fixed choices are not overridden by Effort', async () => {
  const { Agent } = await import('../src/core/agent.js');
  const { TaskRun } = await import('../src/core/task-run.js');
  const config = { ...cfg, model: astra, effort: 'persistent', compactWindow: () => 900000 };
  const agent = new Agent({ config, cwd: dir, model: astra, systemPrompt: 'fixed', io: {}, tools: [
    { name: 'Effort', input_schema: { type: 'object' } }, tool,
  ] });
  const reply = () => completed([{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }]);
  mock(reply(), reply());
  const later = Date.now() + 600000;
  for (const deadline of [later, later + 60000]) {
    await agent.run('work', { task: new TaskRun({ deadline, limit: 5 }) });
    assert.ok(JSON.stringify(calls.at(-1).body.input.at(-1)).includes(new Date(deadline).toISOString()));
  }
  assert.equal(calls[0].body.instructions, calls[1].body.instructions);
  assert.equal(calls[0].body.prompt_cache_key, calls[1].body.prompt_cache_key);
  assert.equal(agent.lastTransport.selected, 'persistent');
  config.effort = 'xhigh';
  assert.equal(agent.toolMap.has('Effort'), false);
  config.effort = null;
  assert.equal(agent.toolMap.has('Effort'), true);
});

test('Astra saves large logs under pressure without mutating old history and adds a single review reminder', async () => {
  const { Agent } = await import('../src/core/agent.js');
  const { toolResultsDir } = await import('../src/core/session.js');
  const { initialEffort, outputCap } = await import('../src/core/astra.js');
  assert.equal(initialEffort([{ type: 'text', text: '翻译 hello' }]), 'medium');
  assert.equal(initialEffort([{ type: 'text', text: '翻译 hello' }, { type: 'image' }]), 'high');
  assert.equal(outputCap('Bash', 100000, 10000, 100000), 100000);
  assert.equal(outputCap('Bash', 100000, 70000, 100000), 32000);
  assert.equal(outputCap('Read', 100000, 90000, 100000), 100000);
  const log = `start\n${'x'.repeat(20000)}\nlast diagnostic`;
  const config = { ...cfg, model: astra, effort: 'xhigh', compactWindow: () => 100000, maxToolResultChars: 100000 };
  const tools = ['Bash', 'Edit'].map(name => ({ name, editsFiles: name === 'Edit', input_schema: { type: 'object' },
    call: async () => ({ content: name === 'Bash' ? log : 'edited' }) }));
  const agent = new Agent({ config, cwd: dir, model: astra, systemPrompt: 'test', io: {}, tools });
  agent.lastContextTokens = 90000;
  const [first] = (await agent.runTools([{ name: 'Bash', id: 'log-1', input: {} }])).results;
  assert.match(first.content, /persisted-output/);
  assert.ok(first.content.includes('last diagnostic') && first.content.length < 5000);
  assert.equal(fs.readFileSync(path.join(toolResultsDir(dir), 'log-1.txt'), 'utf8'), log);
  const edit = id => completed([{ type: 'function_call', name: 'Edit', call_id: id, arguments: '{}' }]);
  mock(edit('e1'), edit('e2'), completed([{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }]));
  await agent.run('改一下');
  assert.equal(calls.length, 3);
  assert.equal((JSON.stringify(calls.at(-1).body.input).match(/Before reporting completion/g) || []).length, 1);
  assert.equal(agent.messages[0].content[0].text, '改一下');
});

test('freeform and protocol downgrades are independent and scoped to the connection', async () => {
  const model = { ...astra, provider: 'other' };
  mock(error(400, 'unsupported custom tool'), completed(), error(404, 'model not found'), error(405, 'missing route'), chatOK(), chatOK());
  const first = await streamMessage(cfg, request(model, { tools: [tool] }));
  assert.equal(first.fallbackReason, 'patch_as_function');
  assert.equal(calls[1].body.tools[0].type, 'function');
  assert.equal(modelCapabilities(model, cfg).freeformPatch, false);
  assert.equal(modelCapabilities(openai, cfg).freeformPatch, true);
  await assert.rejects(streamMessage(cfg, request(model)), { status: 404 });
  const fallback = await streamMessage(cfg, request(model));
  assert.deepEqual([fallback.protocol, fallback.fallbackReason], ['openai', 'responses_unavailable']);
  assert.equal(calls[4].url, 'https://provider.invalid/v1/chat/completions');
  assert.deepEqual(modelCapabilities(model, cfg), none);
  assert.equal(modelEffortLevels(model, cfg).includes('persistent'), false);
  assert.equal(modelRoute(cfg, model).protocol, 'openai');
  await streamMessage(cfg, request(model));
  assert.equal(calls.length, 6);
  connect('other', { preset: 'openai', apiKey: 'test-2' });
  assert.equal(modelCapabilities(model, cfg).freeformPatch, true);
});

test('Messages adapts effort, thinking, cache TTL and output limits without affecting other providers', async () => {
  const model = { id: 'claude-test' };
  const config = { ...cfg, thinkingBudget: 0 };
  mock(error(400, 'does not support the effort parameter'), error(400, 'thinking.type.disabled not supported'),
    error(400, 'cache_control ttl unsupported'), error(400, 'max_tokens: 8192 > 4096'), messagesOK());
  const result = await streamMessage(config, request(model, { system: 'sys', tools: [tool], effort: 'high' }));
  assert.deepEqual([result.protocol, result.fallbackReason, result.cache.ttl], ['anthropic', 'unsupported_effort', '5m']);
  assert.equal(calls[4].body.max_tokens, 4096);
  assert.equal(calls[4].body.thinking, undefined);
  assert.deepEqual(cacheRefusals(cfg, model), ['ttl']);
  const other = buildParams(config, request({ ...model, provider: 'compat' }, { effort: 'high' }));
  assert.deepEqual([other.output_config.effort, other.thinking.type, other.max_tokens], ['high', 'disabled', 8192]);
});

test('a pause can switch protocols without carrying unconfirmed refusals or session headers across', async (t) => {
  let now = Date.now();
  t.mock.method(timing, 'now', () => now);
  t.mock.method(timing, 'sleep', async (ms) => { now += ms; });
  const model = { id: 'claude-paused' };
  mock(error(400, 'messages cache_control'), error(429, 'wait', { 'retry-after': '60' }), completed());
  const events = [];
  const res = await streamMessage({ ...cfg, maxRetries: 1, rateLimitMaxWait: 120000 }, request(model), {
    afterPause: () => request(openai), onEvent: (ev) => events.push(ev.type),
  });
  assert.deepEqual(events, ['rate_limit_wait', 'rate_limit_resume']);
  assert.equal(res.protocol, 'responses');
  assert.equal(calls[2].headers.has('X-Claude-Code-Session-Id'), false);
  assert.deepEqual(cacheRefusals(cfg, model), []);
  assert.deepEqual(cacheRefusals(cfg, openai), []);
});

test('interrupted Messages stream charges partial usage, resets and bills a successful retry once', async (t) => {
  let now = Date.now();
  t.mock.method(timing, 'now', () => now);
  t.mock.method(timing, 'sleep', async (ms) => { now += ms; });
  const bills = [], events = [];
  mock(sse(start, text, delta), messagesOK());
  const res = await streamMessage({ ...cfg, maxRetries: 1, onCost: (cost) => bills.push(cost) }, request({ id: 'claude-opus-5' }), { onEvent: (ev) => events.push(ev.type) });
  assert.equal(res.message.content[0].text, 'hello');
  assert.deepEqual(events, ['block_start', 'text', 'reset', 'retry', 'block_start', 'text', 'block_stop']);
  assert.deepEqual(bills, [res.cost, res.cost]);
});
