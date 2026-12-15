import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { brokerStatus, stopBroker } from '../src/browser/broker.js';

const root = path.resolve(import.meta.dirname, '..');
const brokerFile = fileURLToPath(new URL('../src/browser/broker.js', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A broker of its own, in a config folder of its own (it exits by itself 30 s after its last session).
async function startBroker(t) {
  fs.mkdirSync(path.join(root, '.test-data'), { recursive: true });
  const dir = fs.mkdtempSync(path.join(root, '.test-data', 'broker-'));
  const child = spawn(process.execPath, [brokerFile, '--serve'], { env: { ...process.env, CLAUDE_PRO_CONFIG_DIR: dir }, stdio: 'ignore' });
  child.ended = new Promise((resolve) => child.once('exit', resolve));
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await child.ended; }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  for (let i = 0; i < 50 && !(await brokerStatus(dir)); i++) await sleep(100);
  assert.ok(await brokerStatus(dir), 'the broker is listening');
  return { dir, child };
}

test('stopBroker ends the running broker through its pipe, and does nothing when none runs', async (t) => {
  const { dir, child } = await startBroker(t);
  const started = Date.now();
  assert.equal(await stopBroker({ dir }), true);
  assert.equal(await child.ended, 0);
  assert.ok(Date.now() - started < 1500, 'it does not wait for its timeout');
  assert.equal(await brokerStatus(dir), null);
  assert.equal(await stopBroker({ dir }), false);
});

test('the broker does not quit for a client without its token', async (t) => {
  const { dir, child } = await startBroker(t);
  const state = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find((f) => f.includes('broker') && f.endsWith('.json'))), 'utf8'));
  const sock = net.connect(state.pipe);
  await new Promise((resolve) => sock.once('connect', resolve));
  const reply = new Promise((resolve) => { let s = ''; sock.on('data', (d) => { s += d; }); sock.once('close', () => resolve(s)); });
  sock.write(`${JSON.stringify({ t: 'quit', token: 'not-the-token', protocol: 1 })}\n`);
  assert.match(await reply, /not allowed/);
  await sleep(200);
  assert.equal(child.exitCode, null, 'still running');
  assert.ok(await brokerStatus(dir));
});
