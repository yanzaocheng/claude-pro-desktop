// Run Electron with its own cache, two genuine NSIS packages, an ephemeral test key and a loopback-only origin.
// With --origin only the fixture manifest is local. Download assets from a configured self-hosted origin.
// This exercises the production download code but never invokes either installer.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { hashFile, payload, product, setupName, makeUpdater } from '../../electron/update-feed.js';
import { UpdateManager } from '../../electron/update-manager.js';

const root = path.resolve(import.meta.dirname, '../..');
const base = path.join(root, '.test-data');
const previous = process.env.CPD_PREVIOUS_INSTALLER || path.join(root, 'dist', 'Claude Pro Setup 0.1.1.exe');
const installer = process.env.CPD_NEW_INSTALLER || path.join(root, 'dist', setupName('0.1.2'));
const oldVersion = /(\d+\.\d+\.\d+)\.exe$/i.exec(previous)[1];
const version = /(\d+\.\d+\.\d+)\.exe$/i.exec(installer)[1];
const online = process.argv.includes('--origin');

async function exercise(app, net) {
  const lib = (await import('electron-updater')).default;
  const tmp = process.env.CPD_USER_DATA;
  assert.ok(tmp && path.resolve(tmp).startsWith(base + path.sep));
  app.setPath('userData', tmp);
  await app.whenReady();
  const data = fs.statSync(installer);
  const source = online ? process.env.CPD_ASSET_URL : '';
  if (online) assert.ok(source?.startsWith('https://') && source.endsWith('/'), 'Set CPD_ASSET_URL first');
  const feed = { target: product, version, releaseDate: new Date().toISOString(), releaseNotes: '升级测试',
    files: [{ url: source + setupName(version), sha512: await hashFile(installer), size: data.size }] };
  const pair = generateKeyPairSync('ed25519');
  feed.signature = sign(null, payload(feed), pair.privateKey).toString('base64');
  const name = '/' + setupName(version);
  let mode, full, ranges, bytes;
  const server = http.createServer((req, res) => {
    if (req.url === '/latest.yml') return res.end(JSON.stringify(mode === 'invalid' ? { ...feed, releaseNotes: 'changed' } : feed));
    if (req.url === name + '.blockmap' || req.url === '/' + setupName(oldVersion) + '.blockmap') {
      if (mode === 'fallback') { res.writeHead(404); return res.end(); }
      return res.end(fs.readFileSync((req.url === name + '.blockmap' ? installer : previous) + '.blockmap'));
    }
    if (req.url !== name) { res.writeHead(404); return res.end(); }
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '');
    if (range) {
      const start = Number(range[1]), end = Number(range[2]);
      ranges++;
      bytes += end - start + 1;
      res.writeHead(206, { 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1, 'Content-Range': `bytes ${start}-${end}/${data.size}` });
      fs.createReadStream(installer, { start, end }).pipe(res);
    } else {
      full++;
      res.writeHead(200, { 'Content-Length': data.size });
      fs.createReadStream(installer).pipe(res);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/`;
  try {
    for (mode of online ? ['origin'] : ['invalid', 'delta', 'fallback']) {
      full = ranges = bytes = 0;
      const cache = path.join(tmp, mode);
      fs.mkdirSync(cache);
      fs.copyFileSync(previous, path.join(cache, 'installer.exe'));
      // v0.1.1 predates the update channel. Supply its original index as the local cached old map.
      if (online) fs.copyFileSync(previous + '.blockmap', path.join(cache, 'current.blockmap'));
      const updater = makeUpdater(lib, net.fetch.bind(net), url, pair.publicKey);
      const appAdapter = updater.app;
      const config = path.join(cache, 'app-update.yml');
      fs.writeFileSync(config, `updaterCacheDirName: ${mode}\n`);
      Object.defineProperties(appAdapter, {
        version: { value: oldVersion }, appUpdateConfigPath: { value: config },
        baseCachePath: { value: tmp }, userDataPath: { value: tmp },
      });
      // Use the updater's own SemVer class, not the different version from the application.
      updater.currentVersion = new updater.currentVersion.constructor(oldVersion);
      updater.forceDevUpdateConfig = true;
      updater.on('error', error => { if (mode !== 'invalid') console.error(online ? error.code : error.message); });
      let progress = 0;
      let actualBytes = 0;
      const manager = new UpdateManager({ updater, version: oldVersion,
        preferences: path.join(tmp, 'prefs.json'), publish: state => {
          if (state.progress > 0 && state.phase === 'downloading') {
            progress++;
            actualBytes = Math.max(actualBytes, state.transferred);
          }
        } });
      if (online) {
        let fellBack = false;
        updater.logger = {
          debug() {}, info() {}, warn() {},
          error(message) { if (message.includes('fallback to full download')) fellBack = true; },
        };
        await manager.check();
        assert.equal(manager.state.phase, 'ready', manager.state.message);
        assert.ok(updater.installerPath.startsWith(cache + path.sep));
        assert.equal(await hashFile(updater.installerPath), feed.files[0].sha512);
        assert.ok(!fellBack && actualBytes > 0 && actualBytes < data.size, `差分回退或没有进度：${actualBytes} / ${data.size}`);
        console.log(`PASS origin delta ${oldVersion} -> ${version}: ${actualBytes}/${data.size} bytes, ${progress} progress events, SHA-512 OK`);
        continue;
      }
      await manager.check();
      if (mode === 'invalid') {
        assert.equal(manager.state.phase, 'error');
        assert.equal(full + ranges, 0);
        console.log('PASS modified metadata rejected before download');
        continue;
      }
      assert.equal(manager.state.phase, 'ready', manager.state.message);
      assert.ok(updater.installerPath.startsWith(cache + path.sep));
      assert.equal(await hashFile(updater.installerPath), feed.files[0].sha512);
      if (mode === 'delta') {
        assert.equal(full, 0, 'delta fell back unexpectedly');
        assert.ok(ranges && bytes < data.size);
      } else assert.equal(full, 1);
      console.log(`PASS ${mode} ${oldVersion} -> ${version}: ${ranges} ranges, ${full} full, ${bytes + full * data.size}/${data.size} installer bytes, ${progress} progress events`);
    }
  } finally { server.close(); }
}

if (process.versions.electron) {
  const { app, net } = await import('electron');
  exercise(app, net).then(() => app.exit(0), e => { console.error(e); app.exit(1); });
} else {
  fs.mkdirSync(base, { recursive: true });
  for (const f of [previous, installer]) for (const suffix of ['', '.blockmap']) fs.accessSync(f + suffix);
  const tmp = fs.mkdtempSync(path.join(base, 'updater-'));
  const electron = (await import('electron')).default;
  const child = spawn(electron, [`--user-data-dir=${tmp}`, import.meta.filename, ...(online ? ['--origin'] : [])], {
    stdio: 'inherit', env: { ...process.env, CPD_USER_DATA: tmp, CLAUDE_PRO_CONFIG_DIR: tmp, CLAUDE_PRO_IMPORT_FROM: tmp },
  });
  const [code] = await once(child, 'exit');
  if (code === 0) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  else process.exitCode = 1;
}
