// A deliberate live HTTPS check of the *installed code* in win-unpacked. No package is downloaded or installed.
import { _electron as electron } from 'playwright';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';

const root = path.resolve(import.meta.dirname, '../..');
const tmp = fs.mkdtempSync(path.join(root, '.test-data', 'channel-'));
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version;
const env = { ...process.env, CPD_USER_DATA: tmp, CLAUDE_PRO_CONFIG_DIR: path.join(tmp, 'data'),
  CLAUDE_PRO_IMPORT_FROM: path.join(tmp, 'empty') };
const client = await electron.launch({ executablePath: path.join(root, 'dist/win-unpacked/Claude Pro.exe'), args: [], env });
try {
  const page = await client.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  await page.waitForFunction(() => window.cpd?.updates);
  const before = await page.evaluate(() => window.cpd.updates.configure({ autoCheck: false, autoDownload: false }));
  assert.equal(before.current, version);
  assert.equal(before.autoDownload, false);
  const state = await page.evaluate(() => window.cpd.updates.check());
  assert.ok(['available', 'current'].includes(state.phase), state.message);
  assert.ok(state.lastChecked > 0);
  await page.keyboard.press('Escape');
  await page.evaluate(() => { location.hash = '#/settings'; });
  const card = page.locator('#updateCard');
  await card.waitFor({ state: 'visible' });
  await card.scrollIntoViewIfNeeded();
  assert.ok((await card.innerText()).includes(version));
  await card.screenshot({ path: path.join(root, '.test-data/update-live.png') });
  console.log(`PASS IPC -> signed HTTPS channel: ${version}, ${state.phase}`);
} finally { await client.close(); }
