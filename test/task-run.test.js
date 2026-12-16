import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-task-'));
Object.assign(process.env, { CLAUDE_PRO_CONFIG_DIR: cwd, CLAUDE_PRO_GATEWAY_URL: 'http://127.0.0.1:1', CLAUDE_PRO_ONLINE: '0' });
after(() => fs.rmSync(cwd, { force: true, recursive: true }));
const { TaskRun, TaskLimit, activeRun, withRun } = await import('../src/core/task-run.js');
const { BackgroundTasks } = await import('../src/core/tasks.js');
const { AdmissionQueue, scheduleWorker } = await import('../src/core/scheduler.js');
const { makeTaskTool, TaskOutputTool } = await import('../src/tools/task.js');
const { Agent } = await import('../src/core/agent.js');
const { loadConfig } = await import('../src/config.js');
const config = loadConfig({ cwd, flags: { model: '7bit/gpt-6.3-astra', effort: 'persistent' } });
const agent = (tools = []) => new Agent({ cwd, config, io: {}, systemPrompt: 'test', tools, model: () => config.model });
const answer = () => ({ message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }] }, stopReason: 'end_turn' });
const delegation = { subagent_type: 'Explore', description: 'inspect files', prompt: 'inspect a', effort: 'high' };
const taskTool = () => makeTaskTool(new Map(['Explore', 'Plan'].map((name) => [name, { name }])));
const report = { text: 'found', tokens: 10, toolUses: 1 };

test('parallel Task calls keep both tool results but only launch once; completed and failed work retries', async () => {
  const a = agent([taskTool()]);
  a.task = new TaskRun();
  let calls = 0;
  a.spawnSubagent = async ({ effort }) => {
    assert.equal(effort, 'high');
    if (++calls === 2) throw Error('failed');
    return report;
  };
  const batch = ['one', 'two'].map((id) => ({ name: 'Task', id, input: { ...delegation, description: id } }));
  for (const expected of ['found', 'Error: failed', 'found']) {
    const { results } = await a.runTools(batch, a.task.signal);
    assert.deepEqual(results.map((r) => [r.tool_use_id, r.content]), [['one', expected], ['two', expected]]);
  }
  assert.equal(calls, 3);
});

test('Task matches exact inputs only within one live goal, session, model and depth', async () => {
  const tool = taskTool(), task = new TaskRun();
  let calls = 0;
  const ctx = { task, cwd, config: { sessionId: 'a', agentModelSpec: () => 'm1' },
    spawnSubagent: () => ({ ...report, text: String(++calls) }) };
  const call = (input, context) => tool.call({ ...delegation, ...input }, { ...ctx, ...context });
  const results = await Promise.all([
    call(), call({ effort: 'HIGH' }), call({ effort: 'low' }), call({ subagent_type: 'Plan' }),
    call({ prompt: delegation.prompt + ' ' }), call({}, { cwd: cwd + '/sub' }), call({}, { depth: 1 }),
    call({}, { task: new TaskRun(task.snapshot()) }), call({}, { task: null }), call({}, { task: null }),
    call({}, { config: { ...ctx.config, sessionId: 'b' } }),
    call({}, { config: { ...ctx.config, agentModelSpec: () => 'm2' } }),
  ]);
  assert.equal(results[0].content, results[1].content);
  assert.equal(new Set(results.map((r) => r.content)).size, results.length - 1);
});

test('one waiter can leave; last abort stops work and late cleanup cannot remove a retry', async () => {
  const tool = taskTool(), task = new TaskRun(), jobs = [];
  const spawnSubagent = ({ ctx }) => {
    const job = Promise.withResolvers();
    jobs.push({ ...job, signal: ctx.signal });
    return job.promise;
  };
  const call = (signal) => tool.call(delegation, { task, cwd, signal, spawnSubagent });
  const a = new AbortController(), b = new AbortController();
  const one = call(a.signal), two = call(b.signal);
  await Promise.resolve();
  a.abort();
  await assert.rejects(one, { name: 'AbortError' });
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].signal.aborted, false);
  b.abort();
  const retry = call(task.signal);
  await assert.rejects(two, { name: 'AbortError' });
  assert.equal(jobs[0].signal.aborted, true);
  jobs[0].resolve(report);
  await new Promise((r) => setImmediate(r));
  const duplicate = call(task.signal);
  jobs[1].resolve(report);
  assert.deepEqual((await Promise.all([retry, duplicate])).map((r) => r.content), ['found', 'found']);
  await assert.rejects(call(a.signal), { name: 'AbortError' });
  assert.equal(jobs.length, 2);
});

test('background ids reuse live work only; stopping a joined background wait leaves foreground intact', async () => {
  const tool = taskTool(), tasks = new BackgroundTasks(), task = new TaskRun();
  const gate = Promise.withResolvers(), starts = [], delivered = [];
  tasks.onDone((t) => delivered.push([t.id, t.status, t.owner]));
  const ctx = { cwd, tasks, task, signal: task.signal, spawnSubagent: (r) => { starts.push(r); return gate.promise; } };
  const background = (owner = task) => tool.call({ ...delegation, run_in_background: true }, { ...ctx, task: owner });
  const [one, two] = await Promise.all([background(), background()]);
  assert.match(one.content, /agent_1/);
  assert.equal(one.content, two.content);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].background, true);
  const output = { task_id: 'agent_1' };
  assert.match((await TaskOutputTool.call({ ...output, block: false }, ctx)).content, /do not poll/);
  await assert.rejects(TaskOutputTool.call(output, { ...ctx, signal: AbortSignal.abort() }), { name: 'AbortError' });
  const foreground = tool.call(delegation, ctx);
  tasks.kill('agent_1');
  assert.match((await background()).content, /agent_2/);
  assert.equal(starts[0].ctx.signal.aborted, false);
  const other = new TaskRun(task.snapshot());
  assert.match((await background(other)).content, /agent_3/);
  gate.resolve(report);
  assert.equal((await foreground).content, report.text);
  await Promise.all(tasks.list().map((t) => t.promise));
  assert.equal(starts.length, 2);
  assert.deepEqual(delivered.map(([id, status]) => [id, status]).sort(),
    [['agent_1', 'killed'], ['agent_2', 'completed'], ['agent_3', 'completed']]);
  assert.equal(delivered.find(([id]) => id === 'agent_3')[2], other);
  assert.equal(tasks.get('agent_2').owner, undefined);
  assert.equal(tasks.get('agent_2').key, undefined);
  assert.match((await background()).content, /agent_4/);
  await tasks.get('agent_4').promise;
  assert.equal(starts.length, 3);
});

test('a report uses the original ledger; another goal, report or restart cannot reset it', async () => {
  const a = agent();
  const old = TaskRun.start(config), other = TaskRun.start(config);
  old.charge(9);
  a.notifications.push({ owner: old, text: 'first' }, { owner: other, text: 'second' });
  const { content, task } = a.nextReport();
  assert.equal(task, old);
  a.callModel = async () => { assert.equal(activeRun().task, old); old.charge(1.1); return answer(); };
  await a.run(content, { task });
  assert.equal(a.notifications.length, 1);
  assert.equal(a.nextReport().task, other);
  const restored = new TaskRun(JSON.parse(JSON.stringify(old.snapshot())));
  assert.equal(restored.deadline, old.deadline);
  assert.equal(restored.spent, 10.1);
  await assert.rejects(a.run('report', { task: restored }), TaskLimit);
  assert.equal(other.spent, 0);
  a.callModel = async () => answer();
  await a.run('fresh');
  assert.notEqual(a.lastTask.id, old.id);
  assert.equal(a.lastTask.phase, 'completed');
});

test('admission respects estimates, releases on error, and cancels queued work without running it', async () => {
  const task = new TaskRun({ limit: 1 });
  const q = new AdmissionQueue(3);
  const leave = await q.acquire({ task, reserve: 0.8 });
  const ac = new AbortController();
  const blocked = q.run({ task, reserve: 0.7, signal: ac.signal }, () => assert.fail('ran after cancellation'));
  assert.equal(q.active, 1);
  ac.abort();
  await assert.rejects(blocked, { name: 'AbortError' });
  const second = q.run({ task, reserve: 0.6 }, () => { throw Error('simulated'); });
  leave(); leave();
  await assert.rejects(second, /simulated/);
  assert.equal(q.active, 0);
  assert.equal(task.reserved, 0);
  assert.equal(q.waiting.length, 0);
});

test('independent edits overlap, same-path edits in different sessions serialize and a command waits', async () => {
  const events = [];
  const gate = Promise.withResolvers(), opened = Promise.withResolvers();
  const input_schema = { type: 'object', properties: {} };
  const tools = [{ name: 'Edit', input_schema, editsFiles: true, filePath: (input) => path.resolve(cwd, input.file), async call(input) {
    events.push(input.name);
    if (input.name === 'first') { opened.resolve(); await gate.promise; }
    return { content: 'ok' };
  } }, { name: 'Bash', input_schema, call: async () => { events.push('build'); return { content: 'ok' }; } }];
  const edit = (file, name) => ({ name: 'Edit', id: name, input: { file, name } });
  const one = agent(tools).runTools([edit('a','first'), edit('b','parallel'), { name: 'Bash', id: 'build', input: {} }]);
  await Promise.race([opened.promise, one.then(() => assert.fail('edit never started'))]);
  const two = agent(tools).runTools([edit('a','later')]);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, ['first', 'parallel']);
  gate.resolve();
  const [r] = await Promise.all([one, two]);
  assert.deepEqual(r.results.map((t) => t.tool_use_id), ['first', 'parallel', 'build']);
  assert.deepEqual(events.slice(2).sort(), ['build','later']);
});

test('a real provider attempt charges its own goal and releases the next waiter only after settlement', async (t) => {
  const { saveGatewayLogin } = await import('../src/providers/gateway.js');
  const { streamMessage } = await import('../src/providers/api.js');
  saveGatewayLogin({ url: config.gatewayUrl, apiKey: 'test' });
  const task = new TaskRun({ limit: 0.001 });
  let sent = 0;
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: config.model.id }] });
    sent++;
    return Response.json({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }], usage: { input_tokens: 500, output_tokens: 10 } });
  });
  const request = { model: config.model, effort: 'high', messages: [{ role: 'user', content: 'test' }] };
  const results = await withRun(task, 1, () => Promise.allSettled([streamMessage(config, request), streamMessage(config, request)]));
  assert.equal(sent, 1);
  assert.equal(results.filter((r) => r.reason instanceof TaskLimit).length, 1);
  assert.ok(task.spent > task.limit);
  assert.equal(task.reserved, 0);
});

test('queued foreground workers overtake fresh background work; aged workers regain FIFO', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const task = new TaskRun(), killed = new AbortController(), order = [];
  const gate = Promise.withResolvers();
  const queue = (name, background, signal = task.signal) =>
    scheduleWorker(1, 'interactive', signal, () => order.push(name), { background });
  const parents = Array.from({ length: 3 }, () => scheduleWorker(1, 'interactive', task.signal, () => gate.promise));
  const jobs = [queue('old bg', true), queue('old fg', false)];
  now += 6000;
  jobs.push(queue('new bg', true), queue('new fg', false));
  const cancelled = queue('cancelled', false, killed.signal);
  killed.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual(order, []);
  gate.resolve();
  await Promise.all([...parents, ...jobs]);
  assert.deepEqual(order, ['old bg', 'old fg', 'new fg', 'new bg']);
});

test('nested workers progress even with saturated parents; background history is bounded', async () => {
  const task = TaskRun.start(config);
  const jobs = new BackgroundTasks();
  await withRun(task, 0, async () => {
    await Promise.all(Array.from({ length: 8 }, () => scheduleWorker(1, 'test', task.signal,
      () => scheduleWorker(2, 'test', task.signal, () => assert.equal(activeRun().task.id, task.id)))));
  });
  const live = jobs.start({ owner: task, run: (signal) => new Promise((r, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) });
  for (let n = 0; n < 80; n++) await jobs.start({ run: () => ({ text: 'ok' }) }).promise;
  assert.equal(jobs.list().length, 65);
  task.cancel();
  await live.promise;
  assert.equal(live.status, 'killed');
});
