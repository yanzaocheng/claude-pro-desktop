// A stand-in for an Anthropic Messages endpoint, for the end-to-end tests: free and the same every time. A request
// with tools and no tool result yet gets a tool call (Write `hello.txt`, or Bash when the prompt asks for a command);
// after the result, a short text; a request without tools (a title) gets a title.
import http from 'node:http';

function sse(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const [type, data] of events) res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  res.end();
}

const start = (id) => ['message_start', { message: { id, type: 'message', role: 'assistant', model: 'fake-model', content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 1 } } }];
const stop = (reason, n = 5) => [['message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: n } }], ['message_stop', {}]];

function textReply(res, text) {
  sse(res, [start('msg_text'), ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
    ...[...text].reduce((a, c, i) => (i % 6 ? (a[a.length - 1] += c, a) : [...a, c]), []).map((t) => ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: t } }]),
    ['content_block_stop', { index: 0 }], ...stop('end_turn')]);
}

function toolReply(res, name, input, id = `toolu_${name}`) {
  const json = JSON.stringify(input);
  sse(res, [start('msg_tool'), ['content_block_start', { index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { index: 0, delta: { type: 'text_delta', text: '好的，我来处理。' } }], ['content_block_stop', { index: 0 }],
    ['content_block_start', { index: 1, content_block: { type: 'tool_use', id, name, input: {} } }],
    ['content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: json.slice(0, 10) } }],
    ['content_block_delta', { index: 1, delta: { type: 'input_json_delta', partial_json: json.slice(10) } }],
    ['content_block_stop', { index: 1 }], ...stop('tool_use', 20)]);
}

export function startFakeModel({ cwd, browser, tool }) {
  const seen = [];
  const prompts = []; // the text of each user message that started a turn (what the model was asked)
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'fake-model', display_name: 'Fake' }] }));
      }
      if (req.method !== 'POST' || !req.url.startsWith('/v1/messages')) { res.writeHead(404); return res.end(); }
      const r = JSON.parse(body || '{}');
      if (r.stream === false || !r.tools?.length) return textReply(res, '桌面端测试');
      const last = r.messages.at(-1);
      const content = Array.isArray(last?.content) ? last.content : [{ type: 'text', text: String(last?.content || '') }];
      const toolResult = content.find((b) => b.type === 'tool_result');
      const prompt = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      if (!toolResult) prompts.push(prompt);
      if (browser) {
        // A Browser input to stream, or a final answer. Repeated calls need distinct tool_use ids.
        const reply = browser({ prompt, result: toolResult, tools: r.tools });
        return typeof reply === 'string' ? textReply(res, reply) : toolReply(res, 'Browser', reply, `toolu_Browser_${seen.length}`);
      }
      if (tool) {
        const reply = tool({ prompt, result: toolResult, tools: r.tools });
        return typeof reply === 'string' ? textReply(res, reply) : toolReply(res, reply.name, reply.input, `toolu_${reply.name}_${seen.length}`);
      }
      if (toolResult) {
        const result = content.filter((b) => b.type === 'tool_result').map((b) => (typeof b.content === 'string' ? b.content : JSON.stringify(b.content))).join(' ');
        const said = /node-says-(\S+)/.exec(result);
        return textReply(res, said ? `REPL 结果 ${said[1]}` : '已写入 hello.txt，内容是 hi。');
      }
      if (/^\s*[/!@]/.test(prompt)) return textReply(res, `收到普通消息：${prompt.trim().slice(0, 40)}`);
      if (/node 计算/.test(prompt)) return toolReply(res, 'REPL', { language: 'node', code: 'console.log("node-says-" + (6 * 7) + "-" + process.versions.node)' });
      if (/命令|command/i.test(prompt)) return toolReply(res, 'Bash', { command: 'echo from-bash > ran.txt', description: 'write a file' });
      return toolReply(res, 'Write', { file_path: `${cwd.replace(/\\/g, '/')}/hello.txt`, content: 'hi' });
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, seen, prompts, close: () => server.close() })));
}
