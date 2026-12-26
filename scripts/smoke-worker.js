import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const [command = 'wrangler', ...args] = process.argv.slice(2);
const directory = await mkdtemp(join(tmpdir(), 'telegram-gateway-smoke-'));
const configPath = join(directory, 'wrangler.json');
const secret = 'local-smoke-secret-not-used-in-production';
const config = {
  name: 'telegram-gateway-smoke',
  main: resolve('dist/worker.single.js'),
  compatibility_date: '2025-06-01',
  vars: { BOT_TOKEN: '123456:LOCAL_SMOKE_TOKEN', SUPERGROUP_ID: '-1001234567890', WEBHOOK_SECRET: secret },
  d1_databases: [{ binding: 'TG_BOT_DB', database_name: 'gateway-local-smoke' }],
  kv_namespaces: [{ binding: 'TOPIC_MAP', id: 'local-smoke' }],
};
let child;
let closed = Promise.resolve();
let output = '';

try {
  await writeFile(configPath, JSON.stringify(config));
  child = spawn(command, [...args, 'dev', '--config', configPath, '--ip', '127.0.0.1',
    '--port', '0', '--local', '--test-scheduled', '--persist-to', join(directory, 'data')], {
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', NO_COLOR: '1', FORCE_COLOR: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  });
  closed = new Promise(resolve => child.once('close', resolve));
  child.on('error', error => { output += error.message; });
  const capture = data => { output = (output + data.toString()).slice(-12000); };
  child.stdout.on('data', capture);
  child.stderr.on('data', capture);

  let address;
  for (let attempt = 0; attempt < 240; attempt++) {
    address = output.match(/Ready on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
    if (address || child.exitCode !== null) break;
    await delay(250);
  }
  assert.ok(address, 'Wrangler 未在本地启动');

  const smokeFetch = (path, options = {}) => fetch(address + path, {
    ...options, signal: AbortSignal.timeout(10000),
  });
  const postUpdate = token => smokeFetch('/', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': token },
    body: JSON.stringify({ update_id: 701 }),
  });

  assert.equal((await smokeFetch('/health')).status, 200);
  const d1 = await smokeFetch('/health/d1');
  assert.equal(d1.status, 200);
  assert.equal((await d1.json()).schemaName, 'topic_state_and_delivery_jobs');
  assert.equal((await postUpdate('invalid')).status, 401);
  assert.equal((await postUpdate(secret)).status, 200);
  assert.equal((await postUpdate(secret)).status, 200);
  assert.equal((await smokeFetch('/cdn-cgi/local/scheduled?cron=*+*+*+*+*')).status, 200);
  console.log('本地 Workers 冒烟通过，已验证 D1 迁移、Webhook 和 Scheduled。');
} catch (error) {
  console.error(output);
  throw error;
} finally {
  if (child?.pid && child.exitCode === null) {
    if (process.platform === 'win32') child.kill();
    else process.kill(-child.pid, 'SIGTERM');
    await Promise.race([closed, delay(5000, undefined, { ref: false })]);
  }
  await rm(directory, { recursive: true, force: true });
}
