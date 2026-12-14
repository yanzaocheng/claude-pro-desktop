import fs from 'node:fs';
import path from 'node:path';
import { verifyInstaller } from './update-feed.js';

function explain(e) {
  if (e?.code === 'CPD_VERIFY' || /CHECKSUM|SIGNATURE/.test(e?.code || '')) return '更新校验失败，已阻止安装。请重新检查更新。';
  if (e?.code === 'ENOSPC') return '磁盘空间不足，请清理后重试。';
  if (e?.status) return `更新服务暂不可用（HTTP ${e.status}），请稍后重试。`;
  return '无法完成更新，请检查网络连接和可用磁盘空间后重试。';
}

export class UpdateManager {
  constructor({ updater, version, preferences, publish, confirm, lock, disabled = '' }) {
    this.updater = updater;
    this.preferences = preferences;
    this.publish = publish;
    this.confirm = confirm;
    this.lock = lock;
    this.state = {
      current: version, version: null, phase: disabled ? 'disabled' : 'idle', notes: '', message: disabled,
      progress: 0, transferred: 0, total: 0, lastChecked: 0, autoCheck: true, autoDownload: true,
    };
    try {
      const saved = JSON.parse(fs.readFileSync(preferences, 'utf8'));
      for (const key of ['autoCheck', 'autoDownload']) if (typeof saved[key] === 'boolean') this.state[key] = saved[key];
      if (Number.isSafeInteger(saved.lastChecked)) this.state.lastChecked = saved.lastChecked;
    } catch (e) {
      if (e.code !== 'ENOENT') this.state.autoCheck = this.state.autoDownload = false;
    }
    if (disabled) return;
    // Installation is exclusively initiated by the button and native confirmation, not an app exit.
    Object.assign(updater, {
      autoDownload: false, autoInstallOnAppQuit: false, allowDowngrade: false,
      allowPrerelease: false, disableWebInstaller: true, disableDifferentialDownload: false, logger: null,
    });
    updater.on('error', e => {
      if (this.state.phase === 'installing') this.failed(e);
    });
    updater.on('download-progress', ({ percent, transferred, total }) => {
      if (this.state.phase !== 'downloading') return;
      this.set({ progress: Math.min(99, Math.max(0, Math.floor(percent || 0))), transferred, total });
    });
  }
  set(patch) {
    this.state = { ...this.state, ...patch };
    this.publish(this.state);
    return this.state;
  }
  persist({ autoCheck, autoDownload, lastChecked }) {
    const tmp = this.preferences + '.tmp';
    fs.mkdirSync(path.dirname(tmp), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ autoCheck, autoDownload, lastChecked }), { mode: 0o600 });
    fs.renameSync(tmp, this.preferences);
  }
  configure(values) {
    const patch = {};
    for (const key of ['autoCheck', 'autoDownload']) if (typeof values?.[key] === 'boolean') patch[key] = values[key];
    try { this.persist({ ...this.state, ...patch }); }
    catch { throw new Error('无法保存更新偏好。'); }
    this.set(patch);
    if (patch.autoDownload && this.state.phase === 'available') void this.download();
    return this.state;
  }
  start() {
    if (this.state.phase === 'disabled' || this.timer) return;
    const tick = () => {
      if (this.state.autoCheck && ['idle', 'current', 'error', 'available'].includes(this.state.phase)) void this.check(true);
    };
    this.first = setTimeout(tick, 15000);
    this.timer = setInterval(tick, 6 * 60 * 60 * 1000);
    this.first.unref();
    this.timer.unref();
  }
  stop() {
    clearTimeout(this.first);
    clearInterval(this.timer);
    this.timer = null;
  }
  failed(e) {
    this.unlock?.();
    this.unlock = null;
    this.info = null;
    return this.set({ phase: 'error', message: explain(e), progress: 0, transferred: 0, total: 0 });
  }
  async check(background = false) {
    if (!['idle', 'error', 'current', 'available'].includes(this.state.phase)) return this.state;
    this.info = null;
    this.set({ phase: 'checking', message: '', notes: '', version: null, progress: 0, transferred: 0, total: 0 });
    try {
      const result = await this.updater.checkForUpdates();
      if (!result) throw new Error('Unavailable');
      const lastChecked = Date.now();
      try { this.persist({ ...this.state, lastChecked }); } catch { /* not fatal to a successful check */ }
      if (!result.isUpdateAvailable) return this.set({ phase: 'current', lastChecked, version: this.state.current });
      this.info = result.updateInfo;
      this.set({ phase: 'available', lastChecked, version: this.info.version, notes: this.info.releaseNotes, total: this.info.files[0].size });
      if (this.state.autoDownload && (!background || this.state.autoCheck)) return this.download();
      return this.state;
    } catch (e) { return this.failed(e); }
  }
  async download() {
    if (this.state.phase === 'error' && this.state.version) {
      await this.check();
      if (this.state.phase !== 'available') return this.state;
    }
    if (this.state.phase !== 'available' || !this.info) return this.state;
    this.set({ phase: 'downloading', message: '' });
    try {
      const [file] = await this.updater.downloadUpdate();
      if (file !== this.updater.installerPath) throw new Error('Unexpected file');
      await verifyInstaller(file, this.info);
      return this.set({ phase: 'ready', message: '', progress: 100, transferred: this.state.total });
    } catch (e) { return this.failed(e); }
  }
  async install() {
    if (this.state.phase !== 'ready') return this.state;
    this.set({ phase: 'installing', message: '' });
    try {
      if (!await this.confirm(this.info.version)) return this.set({ phase: 'ready' });
      const gate = await this.lock();
      if (!gate.ok) return this.set({ phase: 'ready', message: gate.message || '任务尚未结束，请稍后再试。' });
      this.unlock = gate.release;
      await verifyInstaller(this.updater.installerPath, this.info);
      if (!gate.valid()) {
        this.unlock();
        this.unlock = null;
        return this.set({ phase: 'ready', message: '工作区状态已变化，请保存后重试。' });
      }
      this.updater.quitAndInstall(true, true);
      return this.state;
    } catch (e) { return this.failed(e); }
  }
}
