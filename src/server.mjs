import http from 'node:http';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { JcodeAdapter } from './jcode.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'public');
const CONTENT_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8' };
const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'Cache-Control': 'no-store'
};
const COOKIE_NAME = 'jcode_mobile_sid';
const sha = (str) => createHash('sha256').update(str).digest();
const constantMatch = (a, b) => timingSafeEqual(sha(a), sha(b));
const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const json = (res, status, data, headers = {}) => {
  res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(data));
};
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
const MAX_ATTACHMENT_TOTAL = 16 * 1024 * 1024;
const MAX_ATTACHMENTS = 5;
const MAX_SEND_BODY_BYTES = 24 * 1024 * 1024;
const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);

async function loadPassword(configHome) {
  await fsp.mkdir(configHome, { recursive: true, mode: 0o700 });
  const passFile = path.join(configHome, 'password');
  try {
    const password = (await fsp.readFile(passFile, 'utf8')).trim();
    if (!password) throw bad('Password file is empty');
    await fsp.chmod(passFile, 0o600);
    return { password, passFile };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const password = randomBytes(24).toString('base64url');
  try { await fsp.writeFile(passFile, `${password}\n`, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; return loadPassword(configHome); }
  return { password, passFile };
}

async function loadSessionSecret(configHome) {
  const secretFile = path.join(configHome, 'session-secret');
  let invalid = false;
  try {
    const secret = (await fsp.readFile(secretFile, 'utf8')).trim();
    if (secret.length >= 32) {
      await fsp.chmod(secretFile, 0o600);
      return secret;
    }
    invalid = true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const secret = randomBytes(32).toString('base64url');
  if (invalid) {
    await fsp.writeFile(secretFile, `${secret}\n`, { mode: 0o600 });
    return secret;
  }
  try { await fsp.writeFile(secretFile, `${secret}\n`, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; return loadSessionSecret(configHome); }
  return secret;
}

async function bodyJson(req, maxBytes = 16_384) {
  const type = (req.headers['content-type'] ?? '').split(';')[0];
  if (type !== 'application/json') throw bad('JSON request required', 415);
  let len = 0;
  const chunks = [];
  for await (const chunk of req) {
    len += chunk.length;
    if (len > maxBytes) throw bad('Request too large', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw bad('Invalid JSON'); }
}

function safeUploadName(value) {
  const name = path.basename(String(value || 'upload')).replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 100);
  return name || 'upload';
}

function decodeAttachment(value) {
  if (typeof value !== 'string' || !value || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw bad('Invalid attachment data');
  const bytes = Buffer.from(value, 'base64');
  if (!bytes.length || bytes.length > MAX_ATTACHMENT_BYTES) throw bad('Each attachment must be between 1 byte and 8 MiB');
  return bytes;
}

async function prepareAttachments(session, attachments) {
  if (attachments === undefined) return { images: [], files: [] };
  if (!Array.isArray(attachments) || attachments.length > MAX_ATTACHMENTS) throw bad('Attach up to 5 files at a time');
  let total = 0;
  const images = [];
  const files = [];
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== 'object') throw bad('Invalid attachment');
    const type = typeof attachment.type === 'string' ? attachment.type.toLowerCase().slice(0, 120) : 'application/octet-stream';
    const bytes = decodeAttachment(attachment.data);
    total += bytes.length;
    if (total > MAX_ATTACHMENT_TOTAL) throw bad('Attachments are limited to 16 MiB per message');
    if (INLINE_IMAGE_TYPES.has(type)) {
      images.push([type, Buffer.from(bytes).toString('base64')]);
      continue;
    }
    if (!session?.working_dir || !path.isAbsolute(session.working_dir)) throw bad('This session has no usable working directory for file uploads');
    const directory = path.join(session.working_dir, '.jcode-mobile-uploads');
    await fsp.mkdir(directory, { recursive: true, mode: 0o700 });
    const storedName = `${randomBytes(8).toString('hex')}-${safeUploadName(attachment.name)}`;
    await fsp.writeFile(path.join(directory, storedName), bytes, { flag: 'wx', mode: 0o600 });
    files.push({ name: safeUploadName(attachment.name), path: `.jcode-mobile-uploads/${storedName}`, absolutePath: path.join(directory, storedName) });
  }
  return { images, files };
}

function safeHistoryImages(images) {
  if (!Array.isArray(images)) return [];
  return images.filter((image) => INLINE_IMAGE_TYPES.has(String(image?.media_type || '').toLowerCase()) && typeof image.data === 'string' && image.data.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(image.data) && image.data.length <= Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4)
    .slice(0, 32)
    .map((image) => ({
      media_type: String(image.media_type).toLowerCase(),
      data: image.data,
      label: typeof image.label === 'string' ? image.label.slice(0, 200) : undefined,
      history_message_index: Number.isInteger(image.history_message_index) ? image.history_message_index : undefined
    }));
}

export async function createApp({ adapter = new JcodeAdapter(), configHome = path.join(os.homedir(), '.config', 'jcode-mobile'), port = 4173, host = '127.0.0.1' } = {}) {
  const { password, passFile } = await loadPassword(configHome);
  const sessionSecret = await loadSessionSecret(configHome);
  const failures = new Map();
  const events = new Set();

  async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const route = url.pathname;
      const method = req.method;
      if (method === 'POST') {
        const origin = req.headers.origin;
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* fail closed */ }
        // Tailscale Serve may preserve Host or forward the external HTTPS host.
        const allowedHosts = [req.headers.host];
        if (req.headers['x-forwarded-proto'] === 'https' && typeof req.headers['x-forwarded-host'] === 'string') {
          allowedHosts.push(req.headers['x-forwarded-host']);
        }
        if (!originHost || !allowedHosts.includes(originHost)) throw bad('Cross-origin request denied', 403);
      }
      const cookie = (req.headers.cookie || '').split(';').map((x) => x.trim())
        .find((x) => x.startsWith(COOKIE_NAME + '='))?.slice(COOKIE_NAME.length + 1);
      const authenticated = cookie && constantMatch(cookie, sessionSecret);
      if (route === '/healthz' && (method === 'GET' || method === 'HEAD')) return json(res, 200, { ok: true, service: 'jcode-mobile' });
      if (route === '/api/auth' && method === 'GET') return json(res, 200, { authenticated: !!authenticated });
      if (route === '/api/login' && method === 'POST') {
        const ip = req.socket.remoteAddress || '';
        const prior = failures.get(ip) || { count: 0, after: 0 };
        if (prior.count >= 6 && Date.now() < prior.after) throw bad('Too many attempts. Retry later.', 429);
        const body = await bodyJson(req);
        if (typeof body.password !== 'string' || !constantMatch(body.password, password)) {
          failures.set(ip, { count: prior.count + 1, after: Date.now() + 15 * 60_000 });
          throw bad('Incorrect access password', 401);
        }
        failures.delete(ip);
        const secure = req.headers['x-forwarded-proto'] === 'https';
        return json(res, 200, { authenticated: true }, {
          'Set-Cookie': `${COOKIE_NAME}=${sessionSecret}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800${secure ? '; Secure' : ''}`
        });
      }
      if (route === '/api/logout' && method === 'POST') return json(res, 200, { authenticated: false }, {
        'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`
      });
      if (route.startsWith('/api/')) {
        if (!authenticated) return json(res, 401, { error: 'Sign in to your local JCode Mobile dashboard.' });
        if (route === '/api/sessions' && method === 'GET') return json(res, 200, { sessions: await (adapter.listWithActivity ? adapter.listWithActivity() : adapter.list()) });
        if (route === '/api/sessions' && method === 'POST') {
          const b = await bodyJson(req);
          if (typeof b.path !== 'string' || !path.isAbsolute(b.path) || b.path.length > 1000) throw bad('Enter an absolute working-directory path');
          if (!(await fsp.stat(b.path).catch(() => null))?.isDirectory()) throw bad('Working directory not found');
          return json(res, 201, { session: await adapter.start('', b.path) });
        }
        const m = route.match(/^\/api\/sessions\/([^/]+)\/(history|stream|runtime|settings|send|cancel|decision|rename)$/);
        if (!m) return json(res, 404, { error: 'Unknown API route' });
        const id = decodeURIComponent(m[1]);
        const op = m[2];
        if (!ID_PATTERN.test(id)) throw bad('Invalid session ID');
        // Authorize only known session IDs rather than passing attacker-controlled paths to SDK.
        const sessions = await adapter.list();
        const session = sessions.find((candidate) => candidate.session_id === id);
        if (!session) throw bad('Session no longer exists; refresh the list', 404);
        if (op === 'history' && method === 'GET') {
          if (typeof adapter.historyWithImages === 'function') {
            const history = await adapter.historyWithImages(id, 120);
            return json(res, 200, { messages: history.messages || [], images: safeHistoryImages(history.images) });
          }
          return json(res, 200, { messages: await adapter.history(id, 120), images: [] });
        }
        if (op === 'runtime' && method === 'GET') {
          if (typeof adapter.runtime !== 'function') return json(res, 200, { runtime: { available: false, reason: 'Runtime usage is not supported by this JCode bridge.' } });
          return json(res, 200, { runtime: await adapter.runtime(id) });
        }
        if (op === 'settings' && method === 'GET') {
          if (typeof adapter.settings !== 'function') return json(res, 200, { settings: { available: false, reason: 'Model selection is not supported by this JCode bridge.' } });
          return json(res, 200, { settings: await adapter.settings(id) });
        }
        if (op === 'stream' && method === 'GET') {
          res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
          res.write('retry: 2000\n: connected\n\n');
          const safeEmit = (event) => {
            if (!res.writableEnded) {
              const sanitized = { ev: event.ev, session_id: id };
              for (const field of ['text', 'name', 'tool_name', 'description', 'request_id', 'status', 'provider', 'model', 'reasoning_effort', 'task_id', 'label', 'summary', 'message', 'call_id', 'output', 'error', 'exit_code']) {
                if (typeof event[field] === 'string') sanitized[field] = event[field].slice(0, 24_000);
              }
              for (const field of ['percent']) {
                if (Number.isFinite(event[field])) sanitized[field] = event[field];
              }
              if (typeof event.done === 'boolean') sanitized.done = event.done;
              try {
                res.write(`data: ${JSON.stringify(sanitized)}\n\n`);
                if (event.ev === 'stream_error') res.end(); // EventSource reconnects
              } catch { /* disconnected */ }
            }
          };
          const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': keepalive\n\n'); }, 20_000);
          let release = () => {};
          const close = () => { clearInterval(heartbeat); release(); events.delete(close); };
          events.add(close);
          res.on('close', close);
          release = await adapter.listen(id, safeEmit);
          if (res.destroyed || res.writableEnded) close();
          return;
        }
        if (method !== 'POST') throw bad('Method not allowed', 405);
        if (op === 'cancel') { await adapter.cancel(id); return json(res, 200, { ok: true }); }
        const b = await bodyJson(req, op === 'send' ? MAX_SEND_BODY_BYTES : 16_384);
        if (op === 'settings') {
          const hasModel = Object.hasOwn(b, 'model');
          const hasEffort = Object.hasOwn(b, 'effort');
          if (!hasModel && !hasEffort) throw bad('Choose a model or reasoning effort');
          if (hasModel && (typeof b.model !== 'string' || b.model.length < 1 || b.model.length > 300)) throw bad('Invalid model');
          if (hasEffort && (typeof b.effort !== 'string' || b.effort.length < 1 || b.effort.length > 40)) throw bad('Invalid reasoning effort');
          if (hasModel) {
            if (typeof adapter.setModel !== 'function') throw bad('Model switching is not supported by this JCode bridge.', 501);
            await adapter.setModel(id, b.model);
          }
          if (hasEffort) {
            if (typeof adapter.setEffort !== 'function') throw bad('Reasoning effort is not supported by this JCode bridge.', 501);
            await adapter.setEffort(id, b.effort);
          }
          return json(res, 200, { ok: true });
        }
        if (op === 'send') {
          if (typeof b.prompt !== 'string' || b.prompt.length > 15_000) throw bad('Prompt must be 0–15,000 characters');
          const prepared = await prepareAttachments(session, b.attachments);
          if (!b.prompt.trim() && !prepared.images.length && !prepared.files.length) throw bad('Add a message or attachment');
          const notes = prepared.files.map((file) => `Attached file "${file.name}" is available at ${file.path}.`);
          const content = [b.prompt.trim(), ...notes].filter(Boolean).join('\n\n') || 'Please inspect the attached image.';
          try {
            await adapter.send(id, content, prepared.images);
          } catch (error) {
            await Promise.all(prepared.files.map((file) => fsp.rm(file.absolutePath, { force: true }).catch(() => {})));
            throw error;
          }
          return json(res, 200, { ok: true, files: prepared.files.map((file) => file.name) });
        } else if (op === 'decision') {
          if (!['allow', 'deny'].includes(b.decision) || typeof b.request_id !== 'string' || b.request_id.length > 150) throw bad('Invalid decision');
          await adapter.decision(id, b.request_id, b.decision);
        } else if (op === 'rename') {
          if (typeof b.title !== 'string' || b.title.trim().length < 1 || b.title.length > 100) throw bad('Title must be 1–100 characters');
          await adapter.rename(id, b.title.trim());
        } else throw bad('Unknown operation', 404);
        return json(res, 200, { ok: true });
      }
      if (method !== 'GET' && method !== 'HEAD') throw bad('Method not allowed', 405);
      // No user-controlled arbitrary file reads. Only a fixed public allowlist.
      const publicFiles = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css', '/manifest.json': 'manifest.json', '/icon.svg': 'icon.svg' };
      const file = publicFiles[route];
      if (!file) throw bad('Not found', 404);
      const bytes = await fsp.readFile(path.join(STATIC, file));
      res.writeHead(200, { ...HEADERS, 'Content-Type': CONTENT_TYPES[path.extname(file)] });
      if (method === 'HEAD') return res.end();
      res.end(bytes);
    } catch (error) {
      if (res.headersSent) { if (!res.writableEnded) res.end(); return; }
      const status = Number.isInteger(error.status) ? error.status : 502;
      // Avoid dumping local socket/credential paths into mobile UI.
      json(res, status, { error: status === 502 ? 'JCode bridge is unavailable or incompatible. Check jcode api-bridge on your laptop.' : error.message });
    }
  }
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return { server, passFile, address: server.address(), close: () => new Promise((resolve) => {
    for (const close of events) close();
    Promise.resolve(adapter.close?.()).finally(() => server.close(resolve));
  }) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.JCODE_MOBILE_PORT || 4173);
  createApp({ port }).then(({ address, passFile }) => {
    console.log(`JCode Mobile: http://127.0.0.1:${address.port}`);
    console.log(`Access password (owner-only file): ${passFile}`);
    console.log(`Display password locally with: cat '${passFile}'`);
    console.log('Connect JCode with: jcode api-bridge');
    console.log('To access from Android use Tailscale Serve (not Funnel): tailscale serve 4173');
  }).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
