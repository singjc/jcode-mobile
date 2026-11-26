#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { access, chmod, mkdir, open, readFile, readdir, rm, writeFile, rename } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stateDir = path.resolve(process.env.JCODE_MOBILE_STATE_DIR || path.join(ROOT, '.local', 'jcode-mobile'));
const logsDir = path.join(stateDir, 'logs');
const stateFile = path.join(stateDir, 'processes.json');
const lockDir = path.join(stateDir, '.launcher-lock');
const configDir = path.join(os.homedir(), '.config', 'jcode-mobile');
const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

const SERVICE_DEFINITIONS = {
  bridge: {
    label: 'JCode bridge',
    command: process.env.JCODE_BIN || 'jcode',
    args: ['api-bridge'],
    match: 'api-bridge',
    log: 'bridge.log'
  },
  mobile: {
    label: 'JCode Mobile',
    command: process.execPath,
    args: [path.join(ROOT, 'src', 'server.mjs')],
    match: path.join('src', 'server.mjs'),
    log: 'mobile.log'
  }
};

function emptyState() {
  return { version: 1, processes: {} };
}

async function readState() {
  try {
    const parsed = JSON.parse(await readFile(stateFile, 'utf8'));
    if (parsed?.version !== 1 || typeof parsed.processes !== 'object') return emptyState();
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return emptyState();
    throw error;
  }
}

async function writeState(state) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const temporary = `${stateFile}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, stateFile);
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function commandLine(pid) {
  if (process.platform !== 'linux') return '';
  try {
    return (await readFile(`/proc/${pid}/cmdline`)).toString().replaceAll('\0', ' ');
  } catch {
    return '';
  }
}

async function ownedProcess(service, entry) {
  if (!processAlive(entry?.pid)) return false;
  const line = await commandLine(entry.pid);
  return Boolean(line && line.includes(service.match));
}

async function externalProcess(name, service) {
  if (process.platform !== 'linux') return 0;
  const scan = process.env.JCODE_MOBILE_EXTERNAL_SCAN;
  if (scan === '0' || scan === 'none' || (scan && scan !== 'all' && scan !== name)) return 0;
  let entries;
  try { entries = await readdir('/proc'); } catch { return 0; }
  for (const value of entries) {
    if (!/^\d+$/.test(value)) continue;
    const pid = Number(value);
    if (pid === process.pid) continue;
    const line = await commandLine(pid);
    if (line && line.includes(service.match)) return pid;
  }
  return 0;
}

async function resolveExecutable(command) {
  if (path.isAbsolute(command)) {
    try {
      await access(command, constants.X_OK);
      return command;
    } catch {
      throw new Error(`Executable is not available: ${command}`);
    }
  }
  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, command);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next PATH entry.
    }
  }
  throw new Error(`${command} executable is not available. Set JCODE_BIN to an executable path.`);
}

async function acquireLock() {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  try {
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(path.join(lockDir, 'owner'), `${process.pid}\n`, { mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let owner;
    try { owner = Number((await readFile(path.join(lockDir, 'owner'), 'utf8')).trim()); } catch { owner = 0; }
    if (processAlive(owner)) throw new Error('Another JCode Mobile launcher command is running.');
    await rm(lockDir, { recursive: true, force: true });
    await mkdir(lockDir, { mode: 0o700 });
    await writeFile(path.join(lockDir, 'owner'), `${process.pid}\n`, { mode: 0o600 });
  }
}

async function releaseLock() {
  await rm(lockDir, { recursive: true, force: true });
}

async function withLock(action) {
  await acquireLock();
  try {
    return await action();
  } finally {
    await releaseLock();
  }
}

async function startService(name, service, state) {
  const current = state.processes[name];
  if (current && await ownedProcess(service, current)) {
    console.log(`${name}=ALREADY_RUNNING pid=${current.pid}`);
    return { entry: current, started: false };
  }
  if (current) delete state.processes[name];

  const existing = await externalProcess(name, service);
  if (existing) {
    console.log(`${name}=ALREADY_RUNNING_EXTERNAL pid=${existing}`);
    return { entry: null, started: false };
  }

  const executable = await resolveExecutable(service.command);

  await mkdir(logsDir, { recursive: true, mode: 0o700 });
  const log = await open(path.join(logsDir, service.log), 'a');
  let child;
  try {
    child = spawn(executable, service.args, {
      cwd: ROOT,
      detached: true,
      stdio: ['ignore', log.fd, log.fd],
      env: process.env,
      windowsHide: true
    });
    child.on('error', () => {});
  } finally {
    await log.close();
  }
  child.unref();
  const entry = {
    pid: child.pid,
    started_at: new Date().toISOString(),
    match: service.match
  };
  state.processes[name] = entry;
  console.log(`${name}=STARTED pid=${child.pid}`);
  return { entry, started: true };
}

async function waitForBridge() {
  if (process.env.JCODE_MOBILE_WAIT_FOR_BRIDGE === '0') return;
  const { JcodeClient } = await import('@1jehuang/jcode-sdk');
  const timeout = Number(process.env.JCODE_MOBILE_BRIDGE_TIMEOUT_MS || 10_000);
  const deadline = Date.now() + (Number.isFinite(timeout) && timeout > 0 ? timeout : 10_000);
  let lastError;
  while (Date.now() < deadline) {
    try {
      const client = await JcodeClient.connect({ clientName: 'jcode-mobile-launcher/0.1.7', requestTimeoutMs: 1_000 });
      await client.close();
      return;
    } catch (error) {
      lastError = error;
      await delay(200);
    }
  }
  throw new Error(`JCode bridge did not become ready${lastError?.message ? `: ${lastError.message}` : ''}`);
}

async function waitForMobile() {
  const port = Number(process.env.JCODE_MOBILE_PORT || 4173);
  if (!Number.isInteger(port) || port <= 0) return;
  const timeout = Number(process.env.JCODE_MOBILE_MOBILE_TIMEOUT_MS || 10_000);
  const deadline = Date.now() + (Number.isFinite(timeout) && timeout > 0 ? timeout : 10_000);
  let lastError;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await delay(200);
  }
  throw new Error(`JCode Mobile did not become ready${lastError?.message ? `: ${lastError.message}` : ''}`);
}

async function startReadyMobile(state) {
  let mobile = await startService('mobile', SERVICE_DEFINITIONS.mobile, state);
  try {
    await waitForMobile();
    return mobile;
  } catch (error) {
    if (mobile.started || !mobile.entry) throw error;
    console.log('mobile=STALE_RESTART');
    await stopService('mobile', SERVICE_DEFINITIONS.mobile, state);
    mobile = await startService('mobile', SERVICE_DEFINITIONS.mobile, state);
    await waitForMobile();
    return { ...mobile, restarted: true };
  }
}

async function up() {
  await withLock(async () => {
    const state = await readState();
    let bridge;
    let mobile;
    try {
      bridge = await startService('bridge', SERVICE_DEFINITIONS.bridge, state);
      await writeState(state);
      await waitForBridge();
      mobile = await startReadyMobile(state);
      await writeState(state);
    } catch (error) {
      if (mobile?.started) await stopService('mobile', SERVICE_DEFINITIONS.mobile, state);
      if (bridge?.started) await stopService('bridge', SERVICE_DEFINITIONS.bridge, state);
      await writeState(state);
      throw error;
    }
  });
  console.log('JCode Mobile is running in the background.');
  const port = Number(process.env.JCODE_MOBILE_PORT || 4173);
  console.log(`Local address: http://127.0.0.1:${port}`);
  const privateAddress = configuredPrivateAddress(port);
  if (privateAddress) console.log(`Private workstation address: ${privateAddress}`);
  else console.log('Private workstation address: not configured. Run tailscale serve --bg 4173 to enable private access.');
}

async function status() {
  await withLock(async () => {
    const state = await readState();
    let changed = false;
    for (const [name, service] of Object.entries(SERVICE_DEFINITIONS)) {
      const entry = state.processes[name];
      if (entry && await ownedProcess(service, entry)) {
        console.log(`${name}=RUNNING pid=${entry.pid}`);
      } else {
        if (entry) { delete state.processes[name]; changed = true; }
        const existing = await externalProcess(name, service);
        console.log(existing ? `${name}=EXTERNAL_RUNNING pid=${existing}` : `${name}=NOT_RUNNING`);
      }
    }
    if (changed) await writeState(state);
  });
}

async function stopService(name, service, state) {
  const entry = state.processes[name];
  if (!entry) {
    console.log(`${name}=NOT_RUNNING`);
    return;
  }
  if (!await ownedProcess(service, entry)) {
    delete state.processes[name];
    console.log(`${name}=NOT_RUNNING`);
    return;
  }
  try { process.kill(-entry.pid, 'SIGTERM'); } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  const deadline = Date.now() + 3_000;
  while (processAlive(entry.pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (processAlive(entry.pid)) {
    try { process.kill(-entry.pid, 'SIGKILL'); } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  }
  delete state.processes[name];
  console.log(`${name}=STOPPED`);
}

async function down() {
  await withLock(async () => {
    const state = await readState();
    await stopService('mobile', SERVICE_DEFINITIONS.mobile, state);
    await stopService('bridge', SERVICE_DEFINITIONS.bridge, state);
    await writeState(state);
  });
}

async function replacePrivateFile(file, contents) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, contents, { mode: 0o600, flag: 'wx' });
    await chmod(temporary, 0o600);
    await rename(temporary, file);
    await chmod(file, 0o600);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function rotatePassword() {
  await withLock(async () => {
    const state = await readState();
    const mobile = state.processes.mobile;
    if (mobile && !await ownedProcess(SERVICE_DEFINITIONS.mobile, mobile)) {
      delete state.processes.mobile;
      await writeState(state);
    }
    const wasRunning = Boolean(mobile && await ownedProcess(SERVICE_DEFINITIONS.mobile, mobile));
    if (wasRunning) await stopService('mobile', SERVICE_DEFINITIONS.mobile, state);
    const password = randomBytes(24).toString('base64url');
    await replacePrivateFile(path.join(configDir, 'password'), `${password}\n`);
    await replacePrivateFile(path.join(configDir, 'sessions.json'), '[]\n');
    await writeState(state);
    if (wasRunning) {
      await startReadyMobile(state);
      await writeState(state);
    }
    console.log(`New JCode Mobile password (displayed once): ${password}`);
    console.log('Existing browser sessions were invalidated.');
  });
}

async function restart() {
  await down();
  await up();
}

function configuredPrivateAddress(port) {
  if (!Number.isInteger(port) || port <= 0) return '';
  if (!process.env.JCODE_MOBILE_TAILSCALE_ADDRESS) {
    try {
      const result = spawnSync('tailscale', ['serve', 'status', '--json'], { encoding: 'utf8', timeout: 3000 });
      if (result.status !== 0 || !result.stdout) return '';
      const status = JSON.parse(result.stdout);
      for (const [host, config] of Object.entries(status?.Web || {})) {
        const proxies = Object.values(config?.Handlers || {}).map((handler) => handler?.Proxy);
        if (proxies.includes(`http://127.0.0.1:${port}`) || proxies.includes(`http://localhost:${port}`)) return `https://${host}`;
      }
    } catch {}
    return '';
  }
  try {
    const url = new URL(process.env.JCODE_MOBILE_TAILSCALE_ADDRESS);
    return url.protocol === 'https:' ? url.origin : '';
  } catch {
    return '';
  }
}

function help() {
  console.log('Usage: node scripts/launcher.mjs <up|status|stop|restart|rotate-password>');
  console.log('  up       Start JCode api-bridge and JCode Mobile in the background.');
  console.log('  status   Show the services started by this launcher.');
  console.log('  stop     Stop only the services started by this launcher.');
  console.log('  restart  Stop and start the services managed by this launcher.');
  console.log('  rotate-password  Replace the owner password atomically and invalidate sessions.');
}

const command = process.argv[2] || 'help';
try {
  if (command === 'up') await up();
  else if (command === 'status') await status();
  else if (command === 'stop' || command === 'down') await down();
  else if (command === 'restart') await restart();
  else if (command === 'rotate-password') await rotatePassword();
  else help();
} catch (error) {
  console.error(`Launcher error: ${error.message}`);
  process.exitCode = 1;
}
