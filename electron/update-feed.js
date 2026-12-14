import { createHash, verify } from 'node:crypto';
import fs from 'node:fs';
import semver from 'semver';

export const feed = 'https://update.7bit.fun/claude-pro/';
export const product = 'fun.7bit.claude-pro-desktop/win32-x64/stable';
export const setupName = version => `Claude-Pro-Setup-${version}.exe`;
export const verificationError = () => Object.assign(new Error('更新签名或安装包校验失败。'), { code: 'CPD_VERIFY' });

// A fixed schema, serialized as JSON (also valid YAML). Never pass unsigned fields to electron-updater.
export function payload(info) {
  const { version, releaseDate, releaseNotes, files } = info;
  return Buffer.from(JSON.stringify([product, version, releaseDate, releaseNotes, files.map(f => [f.url, f.size, f.sha512])]));
}

export function readFeed(raw, publicKey) {
  try {
    if (typeof raw !== 'string' || raw.length > 65536) throw verificationError();
    const { target, version, releaseNotes, releaseDate, files, signature } = JSON.parse(raw);
    if (target !== product || typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) ||
        semver.valid(version) !== version || typeof releaseNotes !== 'string' || releaseNotes.length > 8000 ||
        typeof releaseDate !== 'string' || !Number.isFinite(Date.parse(releaseDate)) ||
        !Array.isArray(files) || files.length !== (version === '0.0.0' ? 0 : 1)) throw verificationError();
    const clean = { version, releaseDate, releaseNotes, files: files.map(({ url, size, sha512 }) => {
      if (typeof url !== 'string' || url.length > 2048 || typeof sha512 !== 'string' ||
          !/^[A-Za-z0-9+/]{86}==$/.test(sha512) || !Number.isSafeInteger(size) || size <= 0 || size > 2 ** 31) {
        throw verificationError();
      }
      const u = new URL(url, feed);
      if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash ||
          !u.pathname.endsWith('/' + setupName(version)) || (url !== u.href && url !== setupName(version))) throw verificationError();
      return { url, size, sha512 };
    }) };
    if (!verify(null, payload(clean), publicKey, Buffer.from(signature, 'base64'))) throw verificationError();
    return clean;
  } catch { throw verificationError(); }
}

export async function hashFile(file) {
  const hash = createHash('sha512');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('base64');
}

export async function verifyInstaller(file, info) {
  const expected = info?.files?.[0];
  if (!file || !expected) throw verificationError();
  const stat = await fs.promises.lstat(file);
  if (!stat.isFile() || stat.size !== expected.size || (await hashFile(file)) !== expected.sha512) throw verificationError();
}

export async function loadFeed(fetch, url, key) {
  const res = await fetch(new URL('latest.yml', url).href, {
    credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw Object.assign(new Error('更新源暂不可用。'), { status: res.status });
  const reader = res.body.getReader();
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.length) > 65536) throw verificationError();
      parts.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return readFeed(Buffer.concat(parts).toString('utf8'), key);
}

export function makeUpdater({ Provider, NsisUpdater }, fetch, base = feed, key = fs.readFileSync(new URL('./update-key.pem', import.meta.url))) {
  class SignedFeed extends Provider {
    constructor(config, app, opts) { super({ ...opts, isUseMultipleRangeRequest: false }); }
    getLatestVersion() { return loadFeed(fetch, base, key); }
    resolveFiles(info) { return info.files.map(file => ({ url: new URL(file.url, base), info: file })); }
  }
  return new NsisUpdater({ provider: 'custom', updateProvider: SignedFeed });
}
