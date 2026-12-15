import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { generateKeyPairSync, sign } from 'node:crypto';
import { product, readFeed, loadFeed, payload, setupName, hashFile } from '../electron/update-feed.js';
import { UpdateManager } from '../electron/update-manager.js';

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
function signed(info) {
  return { ...info, target: product, signature: sign(null, payload(info), privateKey).toString('base64') };
}
const sample = { version: '0.1.3', releaseDate: new Date().toISOString(), releaseNotes: '修复显示问题',
  files: [{ url: setupName('0.1.3'), size: 12, sha512: Buffer.alloc(64).toString('base64') }] };

test('only signed canonical metadata can pick an installer, no web packages or extra fields', () => {
  const data = signed(sample);
  const read = o => readFeed(JSON.stringify(o), publicKey);
  assert.deepEqual(read({ ...data, packages: { x64: 'elsewhere' }, path: 'other' }), sample);
  for (const patch of [{ target: 'other' }, { version: '0.2.0' }, { releaseNotes: 'forged' }, { signature: '' }]) {
    assert.throws(() => read({ ...data, ...patch }), { code: 'CPD_VERIFY' });
  }
  for (const url of ['file:///C:/x.exe', 'https://a.invalid/fake.exe', 'http://example.org/' + setupName('0.1.3'), '//other.com/' + setupName('0.1.3')]) {
    assert.throws(() => read(signed({ ...sample, files: [{ ...sample.files[0], url }] })), { code: 'CPD_VERIFY' });
  }
  const external = signed({ ...sample, files: [{ ...sample.files[0], url: 'https://assets.invalid/bin/' + setupName(sample.version) }] });
  assert.deepEqual(read(external).files, external.files);
  assert.throws(() => read({ ...external, files: sample.files }), { code: 'CPD_VERIFY' });
  assert.equal(read(signed({ ...sample, version: '0.0.0', files: [] })).files.length, 0);
});

test('bounded update feed, no credentials, no redirects, no app data', async () => {
  const get = (res) => loadFeed(async (url, opts) => {
    assert.equal(url, 'https://example.org/latest.yml');
    assert.equal(opts.credentials, 'omit');
    assert.equal(opts.redirect, 'error');
    return res;
  }, 'https://example.org/', publicKey);
  assert.deepEqual(await get(Response.json(signed(sample))), sample);
  await assert.rejects(get(new Response('a'.repeat(65537))), { code: 'CPD_VERIFY' });
  await assert.rejects(get(new Response('internal', { status: 503 })), { status: 503 });
});

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cpd-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const installerPath = path.join(dir, 'test.exe');
  fs.writeFileSync(installerPath, 'example data');
  const info = { ...sample, files: [{ ...sample.files[0], sha512: await hashFile(installerPath) }] };
  const updater = Object.assign(new EventEmitter(), {
    checks: 0, downloads: 0, installs: 0, installerPath,
    async checkForUpdates() { this.checks++; return { updateInfo: info, isUpdateAvailable: true }; },
    async downloadUpdate() { this.downloads++; this.emit('download-progress', { percent: 30, transferred: 3, total: 10 }); return [installerPath]; },
    quitAndInstall(silent, restart) { assert.ok(silent && restart); this.installs++; },
  });
  const history = [];
  const config = { updater, preferences: path.join(dir, 'prefs.json'), version: '0.1.2', publish: s => history.push(s),
    lock: async () => ({ ok: true, valid: () => true, release() {} }) };
  return { updater, config, history, manager: new UpdateManager(config) };
}

test('preferences survive restart; one explicit click installs only after the idle guard', async t => {
  const { updater, config, manager, history } = await fixture(t);
  manager.configure({ autoCheck: false, autoDownload: false, phase: 'ready', url: 'ignored' });
  const again = new UpdateManager(config);
  assert.equal(again.state.autoCheck, false);
  assert.equal(again.state.autoDownload, false);
  assert.equal(again.state.phase, 'idle');
  assert.equal(updater.autoInstallOnAppQuit, false);
  await Promise.all([manager.check(), manager.check()]);
  assert.equal(updater.checks, 1);
  assert.equal(updater.downloads, 0);
  await Promise.all([manager.download(), manager.download()]);
  assert.equal(updater.downloads, 1);
  assert.ok(history.some(x => x.progress === 30));
  assert.equal(manager.state.phase, 'ready');
  assert.equal(updater.installs, 0);
  manager.lock = async () => ({ ok: false, message: '有任务' });
  await manager.install();
  assert.equal(manager.state.phase, 'ready');
  assert.equal(manager.state.message, '有任务');
  assert.equal(updater.installs, 0);
  manager.lock = config.lock;
  await Promise.all([manager.install(), manager.install()]);
  assert.equal(updater.installs, 1);
});

test('automatic check downloads in the background but never restarts by itself', async t => {
  const { updater, manager } = await fixture(t);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const ready = Promise.withResolvers();
  manager.publish = s => { if (s.phase === 'ready') ready.resolve(); };
  manager.start();
  t.after(() => manager.stop());
  t.mock.timers.tick(5000);
  await ready.promise;
  assert.equal(updater.checks, 1);
  assert.equal(updater.downloads, 1);
  t.mock.timers.tick(60 * 60 * 1000);
  assert.equal(updater.checks, 1);
  assert.equal(updater.installs, 0);
  await manager.install();
  assert.equal(updater.installs, 1);
});

test('a swapped cached installer is rejected before restart; error releases the kernel lock', async t => {
  const { manager, updater } = await fixture(t);
  let released = 0;
  manager.lock = async () => ({ ok: true, valid: () => true, release: () => released++ });
  await manager.check();
  assert.equal(manager.state.phase, 'ready');
  fs.writeFileSync(updater.installerPath, 'Example data');
  await manager.install();
  assert.equal(manager.state.phase, 'error');
  assert.match(manager.state.message, /校验/);
  assert.equal(updater.installs, 0);
  assert.equal(released, 1);
  fs.writeFileSync(updater.installerPath, 'example data');
  await manager.download();
  assert.equal(manager.state.phase, 'ready');
  assert.equal(updater.checks, 2);
});

test('an offline check can recover; an invalidated kernel is not restarted', async t => {
  const { manager, updater } = await fixture(t);
  const check = updater.checkForUpdates;
  updater.checkForUpdates = async () => { throw new Error('sensitive diagnostics'); };
  await manager.check();
  assert.equal(manager.state.phase, 'error');
  assert.doesNotMatch(manager.state.message, /sensitive/);
  updater.checkForUpdates = check;
  await manager.check();
  manager.lock = async () => ({ ok: true, valid: () => false, release: () => {} });
  await manager.install();
  assert.equal(manager.state.phase, 'ready');
  assert.equal(updater.installs, 0);
});
