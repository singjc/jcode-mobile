import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

test('background launcher starts, reports, and stops only its services', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'jcode-mobile-launcher-'));
  const fakeJcode = path.join(temp, 'jcode');
  const stateDir = path.join(temp, 'state');
  const port = await freePort();
  const env = {
    ...process.env,
    JCODE_BIN: fakeJcode,
    JCODE_MOBILE_STATE_DIR: stateDir,
    JCODE_MOBILE_PORT: String(port),
    JCODE_MOBILE_EXTERNAL_SCAN: 'none',
    JCODE_MOBILE_WAIT_FOR_BRIDGE: '0',
    XDG_CONFIG_HOME: path.join(temp, 'config')
  };
  await writeFile(fakeJcode, '#!/bin/sh\nsleep 30\n');
  await chmod(fakeJcode, 0o700);

  const launcher = async (command) => run(process.execPath, ['scripts/launcher.mjs', command], { cwd: root, env });
  try {
    const started = await launcher('up');
    assert.match(started.stdout, /bridge=STARTED pid=/);
    assert.match(started.stdout, /mobile=STARTED pid=/);
    assert.match(started.stdout, /Local address: http:\/\/127\.0\.0\.1:\d+/);
    assert.match(started.stdout, /Private workstation address:/);
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.deepEqual(await health.json(), { ok: true, service: 'jcode-mobile' });
    await wait(250);

    const running = await launcher('status');
    assert.match(running.stdout, /bridge=RUNNING pid=/);
    assert.match(running.stdout, /mobile=RUNNING pid=/);

    const stopped = await launcher('stop');
    assert.match(stopped.stdout, /bridge=STOPPED/);
    assert.match(stopped.stdout, /mobile=STOPPED/);

    const after = await launcher('status');
    assert.match(after.stdout, /bridge=NOT_RUNNING/);
    assert.match(after.stdout, /mobile=NOT_RUNNING/);
  } finally {
    await launcher('stop').catch(() => {});
    await rm(temp, { recursive: true, force: true });
  }
});

test('launcher does not replace or stop an external bridge', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'jcode-mobile-launcher-external-'));
  const fakeJcode = path.join(temp, 'jcode');
  const stateDir = path.join(temp, 'state');
  const env = {
    ...process.env,
    JCODE_BIN: fakeJcode,
    JCODE_MOBILE_STATE_DIR: stateDir,
    JCODE_MOBILE_PORT: '0',
    JCODE_MOBILE_EXTERNAL_SCAN: 'bridge',
    JCODE_MOBILE_WAIT_FOR_BRIDGE: '0',
    XDG_CONFIG_HOME: path.join(temp, 'config')
  };
  await writeFile(fakeJcode, '#!/bin/sh\nsleep 30\n');
  await chmod(fakeJcode, 0o700);
  const external = spawn(fakeJcode, ['api-bridge'], { detached: true, stdio: 'ignore' });
  external.unref();
  const launcher = async (command) => run(process.execPath, ['scripts/launcher.mjs', command], { cwd: root, env });
  try {
    await wait(100);
    const started = await launcher('up');
    assert.match(started.stdout, /bridge=ALREADY_RUNNING_EXTERNAL pid=/);
    assert.match(started.stdout, /mobile=STARTED pid=/);

    const stopped = await launcher('stop');
    assert.match(stopped.stdout, /bridge=NOT_RUNNING/);
    assert.match(stopped.stdout, /mobile=STOPPED/);
    assert.doesNotThrow(() => process.kill(external.pid, 0));
  } finally {
    try { process.kill(-external.pid, 'SIGTERM'); } catch {}
    await launcher('stop').catch(() => {});
    await rm(temp, { recursive: true, force: true });
  }
});

test('direct CLI maps service status to the background launcher', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'jcode-mobile-cli-'));
  const env = {
    ...process.env,
    JCODE_MOBILE_STATE_DIR: path.join(temp, 'state'),
    JCODE_MOBILE_EXTERNAL_SCAN: 'none'
  };
  try {
    const result = await run(process.execPath, ['bin/jcode-mobile.mjs', 'service', 'status'], { cwd: root, env });
    assert.match(result.stdout, /bridge=NOT_RUNNING/);
    assert.match(result.stdout, /mobile=NOT_RUNNING/);
    const shorthand = await run(process.execPath, ['bin/jcode-mobile.mjs', 'status'], { cwd: root, env });
    assert.match(shorthand.stdout, /bridge=NOT_RUNNING/);
    assert.match(shorthand.stdout, /mobile=NOT_RUNNING/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('rotate-password atomically replaces private credentials and invalidates sessions', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'jcode-mobile-rotate-'));
  const config = path.join(temp, '.config', 'jcode-mobile');
  const env = { ...process.env, HOME: temp, JCODE_MOBILE_STATE_DIR: path.join(temp, 'state'), JCODE_MOBILE_EXTERNAL_SCAN: 'none' };
  await writeFile(path.join(temp, 'placeholder'), '');
  await mkdir(config, { recursive: true });
  await writeFile(path.join(config, 'password'), 'old-password\n');
  await writeFile(path.join(config, 'sessions.json'), '[{"hash":"' + 'a'.repeat(64) + '","expiresAt":9999999999999}]\n');
  try {
    const result = await run(process.execPath, ['scripts/launcher.mjs', 'rotate-password'], { cwd: root, env });
    const password = result.stdout.match(/New JCode Mobile password \(displayed once\): ([A-Za-z0-9_-]+)/)?.[1];
    assert.ok(password);
    assert.equal(result.stdout.match(new RegExp(password, 'g')).length, 1);
    assert.notEqual(password, 'old-password');
    assert.equal((await readFile(path.join(config, 'sessions.json'), 'utf8')).trim(), '[]');
    assert.equal((await stat(path.join(config, 'password'))).mode & 0o777, 0o600);
    assert.equal((await stat(path.join(config, 'sessions.json'))).mode & 0o777, 0o600);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
