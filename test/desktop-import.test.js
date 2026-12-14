// 从 claude-pro 导入 (src/desktop/import.js), with a made-up ~/.claude-pro: what is copied, what is never copied, and
// that nothing of the desktop client's own is overwritten.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpd-import-'));
const theirs = path.join(root, 'claude-pro');
const ours = path.join(root, 'desktop');
process.env.CLAUDE_PRO_CONFIG_DIR = ours;
process.env.CLAUDE_PRO_IMPORT_FROM = theirs;

const put = (rel, data) => {
  const f = path.join(theirs, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, typeof data === 'string' ? data : JSON.stringify(data));
};
put('providers.json', { deepseek: { apiKey: 'sk-theirs', model: 'deepseek-chat' }, kimi: { apiKey: 'sk-kimi' } });
put('gateway.json', { url: 'https://7bit.fun', apiKey: 'gw-key' });
put('settings.json', { model: '7bit/claude-opus-5-5', cleanupPeriodDays: 3650, env: { A: '1', B: '2' }, theme: 'dark' });
put('CLAUDE.md', '# 我的指令');
put('skills/demo/SKILL.md', '---\nname: demo\n---\nhi');
put('prompts/p.md', 'prompt');
put('projects/C--work/memory/MEMORY.md', '- note');
put('projects/C--work/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl', '{"type":"user"}\n');
put('workspaces.json', { dirs: ['C:\\work'] });
put('paired-devices.json', { secret: true });
put('device.json', { id: 'x' });
put('secrets/token', 'secret');
put('web-remote.json', { on: true });

fs.mkdirSync(ours, { recursive: true });
fs.writeFileSync(path.join(ours, 'providers.json'), JSON.stringify({ deepseek: { apiKey: 'sk-mine', model: 'deepseek-reasoner' } }));
fs.writeFileSync(path.join(ours, 'settings.json'), JSON.stringify({ model: 'deepseek/deepseek-reasoner', env: { A: 'mine' } }));

const imp = await import('../src/desktop/import.js');

test('the preview lists what there is, without copying anything', () => {
  const p = imp.importPreview();
  assert.equal(p.found, true);
  assert.deepEqual(p.config.providers.sort(), ['deepseek', 'kimi']);
  assert.equal(p.config.gateway, true);
  assert.equal(p.config.memories, 1);
  assert.equal(p.sessions.count, 1);
  assert.equal(fs.existsSync(path.join(ours, 'CLAUDE.md')), false);
});

test('config: copied where missing, ours kept; sessions only when asked; never devices, remote or secrets', () => {
  const done = imp.importFromClaudePro({ config: true, sessions: false });
  const providers = JSON.parse(fs.readFileSync(path.join(ours, 'providers.json'), 'utf8'));
  assert.equal(providers.deepseek.apiKey, 'sk-mine'); // ours kept
  assert.equal(providers.kimi.apiKey, 'sk-kimi');
  assert.deepEqual(done.providers.sort(), ['7bit', 'kimi']);
  const settings = JSON.parse(fs.readFileSync(path.join(ours, 'settings.json'), 'utf8'));
  assert.equal(settings.model, 'deepseek/deepseek-reasoner');
  assert.equal(settings.cleanupPeriodDays, 3650);
  assert.deepEqual(settings.env, { A: 'mine', B: '2' });
  assert.equal(settings.theme, undefined);
  for (const f of ['CLAUDE.md', 'gateway.json', 'skills/demo/SKILL.md', 'prompts/p.md', 'projects/C--work/memory/MEMORY.md']) {
    assert.ok(fs.existsSync(path.join(ours, f)), f);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ours, 'workspaces.json'), 'utf8')).dirs, ['C:\\work']);
  assert.equal(fs.existsSync(path.join(ours, 'projects/C--work/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl')), false);
  for (const f of ['paired-devices.json', 'device.json', 'secrets', 'web-remote.json']) assert.equal(fs.existsSync(path.join(ours, f)), false, f);
  // claude-pro's own files are untouched
  assert.equal(JSON.parse(fs.readFileSync(path.join(theirs, 'providers.json'), 'utf8')).deepseek.apiKey, 'sk-theirs');

  const again = imp.importFromClaudePro({ config: false, sessions: true });
  assert.equal(again.sessions, 1);
  assert.ok(fs.existsSync(path.join(ours, 'projects/C--work/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jsonl')));
  // a second import copies nothing new
  const third = imp.importFromClaudePro({ config: true, sessions: true });
  assert.deepEqual([third.providers.length, third.files, third.sessions, third.workspaces], [0, 0, 0, 0]);
});

test('picked conversations: listed read-only, copied, brought up to date, kept once continued here', () => {
  const id = '11111111-2222-4333-8444-555555555555';
  const dir = 'C--proj';
  const line = (o) => JSON.stringify(o) + '\n';
  const start = line({ type: 'meta', cwd: 'C:\\proj', created: 1 }) + line({ type: 'message', message: { role: 'user', content: '帮我重构登录模块' } });
  put(`projects/${dir}/${id}.jsonl`, start);
  put(`projects/${dir}/${id}.history.jsonl.gz`, 'gz1');
  put(`projects/${dir}/sessions-index.json`, { format: 2, files: {} });
  const indexBefore = fs.readFileSync(path.join(theirs, 'projects', dir, 'sessions-index.json'), 'utf8');

  const listed = imp.listClaudeProSessions().find((s) => s.id === id);
  assert.equal(listed.title, '帮我重构登录模块');
  assert.equal(listed.cwd, 'C:\\proj');
  assert.equal(listed.state, 'new');
  // only read: claude-pro's index is as it was
  assert.equal(fs.readFileSync(path.join(theirs, 'projects', dir, 'sessions-index.json'), 'utf8'), indexBefore);

  const mine = path.join(ours, 'projects', dir, `${id}.jsonl`);
  assert.deepEqual(imp.importSessions([{ dir, id }]), { copied: 1, updated: 0, kept: 0 });
  assert.equal(fs.readFileSync(mine, 'utf8'), start);
  assert.ok(fs.existsSync(path.join(ours, 'projects', dir, `${id}.history.jsonl.gz`)));
  assert.equal(fs.existsSync(path.join(ours, 'projects', dir, 'sessions-index.json')), false);
  assert.equal(imp.listClaudeProSessions().find((s) => s.id === id).state, 'imported');
  assert.deepEqual(imp.importSessions([{ dir, id }]), { copied: 0, updated: 0, kept: 1 });

  // claude-pro went on with it: ours is brought up to date
  const more = start + line({ type: 'message', message: { role: 'assistant', content: '好的' } });
  fs.writeFileSync(path.join(theirs, 'projects', dir, `${id}.jsonl`), more);
  assert.equal(imp.listClaudeProSessions().find((s) => s.id === id).state, 'behind');
  assert.deepEqual(imp.importSessions([{ dir, id }]), { copied: 0, updated: 1, kept: 0 });
  assert.equal(fs.readFileSync(mine, 'utf8'), more);

  // the desktop client went on with it too: it is kept, never overwritten
  fs.appendFileSync(mine, line({ type: 'message', message: { role: 'user', content: '在桌面端继续' } }));
  fs.appendFileSync(path.join(theirs, 'projects', dir, `${id}.jsonl`), line({ type: 'message', message: { role: 'user', content: '在命令行继续，更长一些的内容' } }));
  assert.deepEqual(imp.importSessions([{ dir, id }]), { copied: 0, updated: 0, kept: 1 });
  assert.match(fs.readFileSync(mine, 'utf8'), /在桌面端继续/);

  // nothing outside the two folders can be named
  assert.deepEqual(imp.importSessions([{ dir: '..', id }, { dir: 'a/b', id }, { dir, id: '../../x' }]), { copied: 0, updated: 0, kept: 0 });
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));
