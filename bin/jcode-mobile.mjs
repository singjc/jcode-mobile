#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const launcher = path.join(root, 'scripts', 'launcher.mjs');
const actions = { start: 'up', stop: 'stop', status: 'status', restart: 'restart', 'rotate-password': 'rotate-password' };
const [first, second, ...rest] = process.argv.slice(2);
const scope = actions[first] ? 'service' : first;
const action = actions[first] ? first : second;
const extra = actions[first] ? [second, ...rest].filter((value) => value !== undefined) : rest;

function help() {
  console.log('Usage: jcode-mobile service <start|stop|status|restart|rotate-password>');
  console.log('       npm run service -- <start|stop|status|restart|rotate-password>');
  console.log('       jcode-mobile --help');
}

if (scope === '--help' || scope === '-h' || !scope) {
  help();
} else if (scope !== 'service' || !actions[action] || extra.length) {
  console.error('Usage: jcode-mobile service <start|stop|status|restart|rotate-password>');
  process.exitCode = 2;
} else {
  const child = spawn(process.execPath, [launcher, actions[action]], { cwd: root, stdio: 'inherit', env: process.env });
  child.on('error', (error) => {
    console.error(`jcode-mobile: ${error.message}`);
    process.exitCode = 1;
  });
  child.on('exit', (code, signal) => {
    if (signal) process.exitCode = 1;
    else process.exitCode = code ?? 1;
  });
}
