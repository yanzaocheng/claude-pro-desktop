import { listPackage, statFile, extractFile } from '@electron/asar';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// A source edit during packing can shift later entries in the archive. Reject that build before signing.
const root = path.resolve(import.meta.dirname, '../..');
const file = path.resolve(process.argv[2] || path.join(root, 'dist/win-unpacked/resources/app.asar'));
let count = 0;
for (const entry of listPackage(file)) {
  const name = entry.slice(1);
  const stat = statFile(file, name);
  if (stat.files || stat.link) continue;
  const bytes = extractFile(file, name);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), stat.integrity?.hash, `ASAR checksum: ${name}`);
  if (/^(electron|src)[\\/]/.test(name)) {
    assert.ok(fs.readFileSync(path.join(root, name)).equals(bytes), `Source changed while packing: ${name}`);
  }
  count++;
}
assert.equal(JSON.parse(extractFile(file, 'package.json')).version, JSON.parse(fs.readFileSync(path.join(root,'package.json'))).version);
console.log(`PASS ASAR checksums: ${count} files`);
