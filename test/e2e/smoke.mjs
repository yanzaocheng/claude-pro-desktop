// Starts the real app with a data folder of its own (never the user's), waits for the console to load, checks the
// API through the app:// scheme and the sidebar's event stream, and saves screenshots in .test-data/.
import { _electron as electron } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '..');
const out = path.join(root, '.test-data');
const userData = path.join(out, `run-${Date.now()}`);
fs.mkdirSync(userData, { recursive: true });

const app = await electron.launch({ args: [root], cwd: root, env: { ...process.env, CPD_USER_DATA: userData,
  CLAUDE_PRO_CONFIG_DIR: path.join(userData, 'data'), CLAUDE_PRO_IMPORT_FROM: path.join(userData, 'claude-pro') } });
const fail = async (why) => { console.error('FAIL', why); try { await app.close(); } catch {} process.exit(1); };
try {
  const page = await app.firstWindow();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForFunction(() => !document.querySelector('#ws .ws-empty')?.textContent?.includes('正在加载'), null, { timeout: 20000 }).catch(() => {});
  const ping = await page.evaluate(async () => (await fetch('/api/ping')).json());
  if (!ping.ok || !ping.desktop) await fail('ping ' + JSON.stringify(ping));
  // the sidebar's server-sent events arrive through the scheme too
  const streamed = await page.evaluate(() => new Promise((resolve) => {
    const es = new EventSource('/api/workspace/events');
    const t = setTimeout(() => { es.close(); resolve('timeout'); }, 8000);
    es.addEventListener('workspace', () => { clearTimeout(t); es.close(); resolve('ok'); });
    es.onerror = () => {};
  }));
  await page.waitForTimeout(1500);
  await page.screenshot({ path: path.join(out, 'smoke-home.png') });
  for (const hash of ['#/new', '#/providers', '#/settings']) {
    await page.evaluate((h) => { location.hash = h; }, hash);
    await page.waitForTimeout(1200);
    await page.screenshot({ path: path.join(out, `smoke-${hash.slice(2)}.png`) });
  }
  console.log(JSON.stringify({ ping: { version: ping.version, hosted: ping.hosted }, workspaceStream: streamed, pageErrors: errors.slice(0, 10) }, null, 1));
  const dataDir = path.join(userData, 'data');
  if (!fs.existsSync(dataDir)) await fail('no data dir');
  await app.close();
  if (streamed !== 'ok') process.exit(1);
} catch (e) { await fail(e.stack || e); }
