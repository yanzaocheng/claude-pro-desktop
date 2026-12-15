import { fileURLToPath } from 'node:url';
import path from 'node:path';

// Shells and Node workers can only open real files. Rewrite only our own packaged files.
export function onDisk(url) {
  const file = fileURLToPath(url);
  if (!process.versions.electron || !process.resourcesPath) return file;
  const archive = path.join(process.resourcesPath, 'app.asar');
  return file.startsWith(archive + path.sep) ? archive + '.unpacked' + file.slice(archive.length) : file;
}
