'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

test('sidecar starts on loopback and protects RPC with per-launch bearer token', async (t) => {
  const token = crypto.randomBytes(48).toString('hex');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppt-sidecar-'));
  const script = path.join(__dirname, '..', 'src', 'backend', 'sidecar.js');
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, PPT_SIDECAR_TOKEN: token, PPT_SIDECAR_PORT: '0', PPT_DATA_DIR: dataDir },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(async () => {
    if (child.exitCode == null) child.kill('SIGTERM');
    await new Promise(resolve => {
      if (child.exitCode != null) return resolve();
      child.once('exit', resolve);
      setTimeout(resolve, 3000).unref();
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const ready = await new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => reject(new Error('sidecar startup timed out')), 10000);
    child.once('error', reject);
    child.stdout.on('data', chunk => {
      output += chunk.toString();
      const newline = output.indexOf('\n');
      if (newline >= 0) {
        clearTimeout(timeout);
        try { resolve(JSON.parse(output.slice(0, newline))); } catch (error) { reject(error); }
      }
    });
    child.once('exit', code => reject(new Error('sidecar exited before ready: ' + code)));
  });

  assert.equal(ready.ready, true);
  assert.ok(ready.port > 0);
  const base = 'http://127.0.0.1:' + ready.port;
  const health = await fetch(base + '/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ready, true);

  const denied = await fetch(base + '/rpc', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'app:get-state', args: [] })
  });
  assert.equal(denied.status, 401);

  const accepted = await fetch(base + '/rpc', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'app:get-state', args: [] })
  });
  assert.equal(accepted.status, 200);
  const response = await accepted.json();
  assert.ok(response.result.settings);
  assert.equal(response.result.settings.accountMode, 'DEMO');
});
