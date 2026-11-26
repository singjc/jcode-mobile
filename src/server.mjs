import http from 'node:http';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import * as webPush from 'web-push';
import { JcodeAdapter } from './jcode.mjs';
import { collectDiagnostics, submitIssueReport } from './issue-report.mjs';
import { loadNativePushDevices, loadNativePushProviders, nativePushStatus, normalizeNativePushDevice, saveNativePushDevices, sendNativePush } from './native-push.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'public');
const CONTENT_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8' };
const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'Cache-Control': 'no-store'
};
const COOKIE_NAME = 'jcode_mobile_sid';
const NATIVE_ORIGINS = new Set(['capacitor://localhost', 'http://localhost', 'https://localhost']);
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
const MAX_ISSUE_REPORTS_PER_HOUR = 5;
const MAX_TRACKED_CLIENTS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
const VAPID_SUBJECT = 'https://github.com/1jehuang/jcode-mobile';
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

async function loadSessions(configHome) {
  const sessionFile = path.join(configHome, 'sessions.json');
  try {
    const entries = JSON.parse(await fsp.readFile(sessionFile, 'utf8'));
    await fsp.chmod(sessionFile, 0o600);
    const sessions = new Map();
    if (Array.isArray(entries)) {
      for (const entry of entries) {
        if (typeof entry?.hash === 'string' && /^[a-f0-9]{64}$/.test(entry.hash) && Number.isFinite(entry.expiresAt) && entry.expiresAt > Date.now()) sessions.set(entry.hash, { createdAt: Number(entry.createdAt) || Date.now(), expiresAt: entry.expiresAt });
      }
    }
    return { file: sessionFile, sessions };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { file: sessionFile, sessions: new Map() };
  }
}

async function saveSessions(file, sessions) {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await fsp.writeFile(temporary, `${JSON.stringify([...sessions].map(([hash, value]) => ({ hash, ...value })))}\n`, { mode: 0o600 });
  await fsp.rename(temporary, file);
  await fsp.chmod(file, 0o600);
}
async function loadPushKeys(configHome) {
  const keyFile = path.join(configHome, 'push-keys.json');
  try {
    const keys = JSON.parse(await fsp.readFile(keyFile, 'utf8'));
    if (typeof keys.publicKey === 'string' && typeof keys.privateKey === 'string') {
      await fsp.chmod(keyFile, 0o600);
      return keys;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const keys = webPush.generateVAPIDKeys();
  await fsp.writeFile(keyFile, `${JSON.stringify(keys)}\n`, { mode: 0o600 });
  return keys;
}

async function loadPushSubscriptions(configHome) {
  const subscriptionFile = path.join(configHome, 'push-subscriptions.json');
  try {
    const entries = JSON.parse(await fsp.readFile(subscriptionFile, 'utf8'));
    await fsp.chmod(subscriptionFile, 0o600);
    return { file: subscriptionFile, subscriptions: new Map(Array.isArray(entries) ? entries.filter((entry) => entry?.endpoint).map((entry) => [entry.endpoint, entry]) : []) };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { file: subscriptionFile, subscriptions: new Map() };
  }
}

async function savePushSubscriptions(file, subscriptions) {
  await fsp.writeFile(file, `${JSON.stringify([...subscriptions.values()])}\n`, { mode: 0o600 });
  await fsp.chmod(file, 0o600);
}

function normalizePushPreferences(value) {
  return {
    review: value?.review !== false,
    done: value?.done !== false
  };
}

function normalizePushSubscription(value) {
  if (!value || typeof value !== 'object' || typeof value.endpoint !== 'string' || !/^https:\/\//.test(value.endpoint) || value.endpoint.length > 2048) throw bad('Invalid push subscription');
  if (!value.keys || typeof value.keys.p256dh !== 'string' || typeof value.keys.auth !== 'string' || value.keys.p256dh.length > 512 || value.keys.auth.length > 512) throw bad('Invalid push subscription keys');
  return {
    endpoint: value.endpoint,
    expirationTime: Number.isFinite(value.expirationTime) ? value.expirationTime : null,
    keys: { p256dh: value.keys.p256dh, auth: value.keys.auth }
  };
}

async function bodyJson(req, maxBytes = 16_384) {
  const type = (req.headers['content-type'] ?? '').split(';')[0];
  if (type !== 'application/json') throw bad('JSON request required', 415);
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) throw bad('Request too large', 413);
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
  const sessionState = await loadSessions(configHome);
  const sessionMaxAge = 7 * 24 * 60 * 60_000;
  const pruneSessions = () => {
    const now = Date.now();
    let changed = false;
    for (const [hash, session] of sessionState.sessions) if (session.expiresAt <= now) { sessionState.sessions.delete(hash); changed = true; }
    return changed;
  };
  if (pruneSessions()) await saveSessions(sessionState.file, sessionState.sessions);
  const vapidKeys = await loadPushKeys(configHome);
  webPush.setVapidDetails(VAPID_SUBJECT, vapidKeys.publicKey, vapidKeys.privateKey);
  const pushState = await loadPushSubscriptions(configHome);
  const nativePushState = await loadNativePushDevices(configHome);
  const nativePushProviders = await loadNativePushProviders();
  const failures = new Map();
  const issueReports = new Map();
  const events = new Set();
  const sessionLabels = new Map();

  async function notifyPush(event) {
    if (!['permission_request', 'turn_done'].includes(event?.ev) || typeof event.session_id !== 'string') return;
    const kind = event.ev === 'permission_request' ? 'review' : 'done';
    const label = sessionLabels.get(event.session_id) || 'JCode session';
    const payload = JSON.stringify({
      title: kind === 'review' ? `Review needed · ${label}` : `Response ready · ${label}`,
      body: kind === 'review' ? 'JCode is waiting for your permission.' : 'JCode has a new response or background update.',
      data: { url: `/?session=${encodeURIComponent(event.session_id)}`, sessionId: event.session_id },
      tag: `jcode-${event.session_id}-${kind}`
    });
    let changed = false;
    await Promise.all([...pushState.subscriptions.values()].map(async (entry) => {
      if (entry.preferences?.[kind] === false) return;
      try {
        const { preferences: _preferences, ...subscription } = entry;
        await webPush.sendNotification(subscription, payload, { TTL: 3600 });
        entry.lastUsedAt = Date.now();
        changed = true;
      } catch (error) {
        if ([404, 410].includes(error.statusCode)) {
          pushState.subscriptions.delete(entry.endpoint);
          changed = true;
        }
      }
    }));
    if (changed) await savePushSubscriptions(pushState.file, pushState.subscriptions).catch(() => {});
    const nativeResults = await sendNativePush(nativePushProviders, nativePushState.devices, {
      kind,
      title: kind === 'review' ? `Review needed · ${label}` : `Response ready · ${label}`,
      body: kind === 'review' ? 'JCode is waiting for your permission.' : 'JCode has a new response or background update.',
      data: { url: `/?session=${encodeURIComponent(event.session_id)}`, sessionId: event.session_id }
    });
    let nativeChanged = false;
    for (const result of nativeResults) {
      if (result.ok) continue;
      if ([404, 410].includes(result.error?.statusCode) || result.error?.providerData?.error?.status === 'UNREGISTERED') {
        nativePushState.devices.delete(`${result.device.platform}:${result.device.token}`);
        nativeChanged = true;
      }
    }
    if (nativeChanged) await saveNativePushDevices(nativePushState.file, nativePushState.devices).catch(() => {});
  }

  const removeEventListener = typeof adapter.onEvent === 'function'
    ? adapter.onEvent((event) => { void notifyPush(event); })
    : () => {};
  if (pushState.subscriptions.size || nativePushState.devices.size) await Promise.resolve(adapter.ensureGlobalWatcher?.()).catch(() => {});

  async function handler(req, res) {
    try {
      const url = new URL(req.url, 'http://localhost');
      const route = url.pathname;
      const method = req.method;
      const origin = req.headers.origin || '';
      const nativeOrigin = NATIVE_ORIGINS.has(origin);
      if (nativeOrigin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Vary', 'Origin');
      }
      if (nativeOrigin && method === 'OPTIONS' && route.startsWith('/api/')) {
        return json(res, 204, null);
      }
      if (method === 'POST') {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* fail closed */ }
        // Tailscale Serve may preserve Host or forward the external HTTPS host.
        const allowedHosts = [req.headers.host];
        if (req.headers['x-forwarded-proto'] === 'https' && typeof req.headers['x-forwarded-host'] === 'string') {
          allowedHosts.push(req.headers['x-forwarded-host']);
        }
        if (!nativeOrigin && (!originHost || !allowedHosts.includes(originHost))) throw bad('Cross-origin request denied', 403);
      }
      const cookie = (req.headers.cookie || '').split(';').map((x) => x.trim())
        .find((x) => x.startsWith(COOKIE_NAME + '='))?.slice(COOKIE_NAME.length + 1);
      const cookieHash = cookie && /^[A-Za-z0-9_-]{20,256}$/.test(cookie) ? sha(cookie).toString('hex') : null;
      const authenticated = !!cookieHash && sessionState.sessions.has(cookieHash) && sessionState.sessions.get(cookieHash).expiresAt > Date.now();
      if (cookieHash && !authenticated && sessionState.sessions.has(cookieHash)) { sessionState.sessions.delete(cookieHash); await saveSessions(sessionState.file, sessionState.sessions); }
      if (route === '/healthz' && (method === 'GET' || method === 'HEAD')) return json(res, 200, { ok: true, service: 'jcode-mobile' });
      if (route === '/readyz' && (method === 'GET' || method === 'HEAD')) return json(res, 200, { ok: true, service: 'jcode-mobile' });
      if (route === '/api/auth' && method === 'GET') return json(res, 200, { authenticated: !!authenticated });
      if (route === '/api/login' && method === 'POST') {
        const ip = req.socket.remoteAddress || '';
        if (failures.size > MAX_TRACKED_CLIENTS) {
          for (const [key, value] of failures) if (Date.now() >= value.after) failures.delete(key);
          while (failures.size > MAX_TRACKED_CLIENTS) failures.delete(failures.keys().next().value);
        }
        const prior = failures.get(ip) || { count: 0, after: 0 };
        if (prior.count >= 6 && Date.now() < prior.after) throw bad('Too many attempts. Retry later.', 429);
        const body = await bodyJson(req);
        if (typeof body.password !== 'string' || !constantMatch(body.password, password)) {
          failures.set(ip, { count: prior.count + 1, after: Date.now() + 15 * 60_000 });
          throw bad('Incorrect access password', 401);
        }
        failures.delete(ip);
        const token = randomBytes(32).toString('base64url');
        sessionState.sessions.set(sha(token).toString('hex'), { createdAt: Date.now(), expiresAt: Date.now() + sessionMaxAge });
        await saveSessions(sessionState.file, sessionState.sessions);
        const secure = req.headers['x-forwarded-proto'] === 'https' || nativeOrigin;
        const sameSite = nativeOrigin ? 'None' : 'Strict';
        return json(res, 200, { authenticated: true }, {
          'Set-Cookie': `${COOKIE_NAME}=${token}; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=604800${secure ? '; Secure' : ''}`
        });
      }
      if (route === '/api/logout' && method === 'POST') {
        if (cookieHash && sessionState.sessions.delete(cookieHash)) await saveSessions(sessionState.file, sessionState.sessions);
        const secure = req.headers['x-forwarded-proto'] === 'https' || nativeOrigin;
        const sameSite = nativeOrigin ? 'None' : 'Strict';
        return json(res, 200, { authenticated: false }, {
          'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=${sameSite}; Path=/; Max-Age=0${secure ? '; Secure' : ''}`
        });
      }
      if (route.startsWith('/api/')) {
        if (!authenticated) return json(res, 401, { error: 'Sign in to your local JCode Mobile dashboard.' });
        if (route === '/api/sessions' && method === 'GET') {
          const sessions = await (adapter.listWithActivity ? adapter.listWithActivity() : adapter.list());
          for (const session of sessions) if (typeof session?.session_id === 'string') sessionLabels.set(session.session_id, session.title || session.agent_label || 'JCode session');
          return json(res, 200, { sessions });
        }
        if (route === '/api/push/config' && method === 'GET') {
          const endpoint = url.searchParams.get('endpoint');
          const existing = endpoint ? pushState.subscriptions.get(endpoint) : null;
          return json(res, 200, { available: true, publicKey: vapidKeys.publicKey, public_key: vapidKeys.publicKey, subscribed: !!existing, preferences: existing?.preferences || normalizePushPreferences() });
        }
        if (route === '/api/issue-report/diagnostics' && method === 'GET') {
          return json(res, 200, { diagnostics: await collectDiagnostics(configHome) });
        }
        if (route === '/api/issue-report' && method === 'POST') {
          const body = await bodyJson(req, 20_000);
          if (typeof body.title !== 'string' || body.title.trim().length < 3 || body.title.length > 160) throw bad('Title must be 3–160 characters');
          if (typeof body.description !== 'string' || body.description.trim().length < 10 || body.description.length > 10_000) throw bad('Description must be 10–10,000 characters');
          if (body.session_id !== undefined && (typeof body.session_id !== 'string' || !ID_PATTERN.test(body.session_id))) throw bad('Invalid session ID');
          const ip = req.socket.remoteAddress || '';
          const now = Date.now();
          if (issueReports.size > MAX_TRACKED_CLIENTS) {
            for (const [key, value] of issueReports) if (now - value.startedAt >= 60 * 60_000) issueReports.delete(key);
            while (issueReports.size > MAX_TRACKED_CLIENTS) issueReports.delete(issueReports.keys().next().value);
          }
          const reportState = issueReports.get(ip);
          if (reportState && now - reportState.startedAt < 60 * 60_000 && reportState.count >= MAX_ISSUE_REPORTS_PER_HOUR) throw bad('Too many issue reports. Retry later.', 429);
          if (!reportState || now - reportState.startedAt >= 60 * 60_000) issueReports.set(ip, { startedAt: now, count: 1 });
          else reportState.count += 1;
          const selectedSession = body.session_id ? `\nSelected session: ${body.session_id}` : '';
          const diagnostics = `${await collectDiagnostics(configHome)}${selectedSession}`.slice(0, 50_000);
          return json(res, 201, await submitIssueReport({ configHome, title: body.title.trim(), description: body.description.trim(), diagnostics }));
        }
        if (route === '/api/push/register' && method === 'POST') {
          const body = await bodyJson(req, 16_384);
          const device = normalizeNativePushDevice(body);
          const key = `${device.platform}:${device.token}`;
          const previous = nativePushState.devices.get(key);
          nativePushState.devices.set(key, { ...device, createdAt: previous?.createdAt || Date.now(), updatedAt: Date.now(), lastUsedAt: previous?.lastUsedAt || null });
          await saveNativePushDevices(nativePushState.file, nativePushState.devices);
          await Promise.resolve(adapter.ensureGlobalWatcher?.()).catch(() => {});
          return json(res, 200, { registered: true, platform: device.platform, preferences: device.preferences, providerConfigured: !!nativePushProviders[device.platform === 'android' ? 'fcm' : 'apns'] });
        }
        if (route === '/api/push/unregister' && method === 'POST') {
          const body = await bodyJson(req, 16_384);
          const device = normalizeNativePushDevice(body);
          nativePushState.devices.delete(`${device.platform}:${device.token}`);
          await saveNativePushDevices(nativePushState.file, nativePushState.devices);
          return json(res, 200, { registered: false });
        }
        if (route === '/api/push/native-status' && method === 'GET') {
          return json(res, 200, nativePushStatus(nativePushProviders, nativePushState.devices));
        }
        if (route === '/api/push/subscribe' && method === 'POST') {
          const body = await bodyJson(req, 32_768);
          const subscription = normalizePushSubscription(body.subscription || body);
          pushState.subscriptions.set(subscription.endpoint, { ...subscription, preferences: normalizePushPreferences(body.preferences), createdAt: pushState.subscriptions.get(subscription.endpoint)?.createdAt || Date.now(), lastUsedAt: Date.now() });
          await savePushSubscriptions(pushState.file, pushState.subscriptions);
          await Promise.resolve(adapter.ensureGlobalWatcher?.()).catch(() => {});
          return json(res, 200, { subscribed: true, preferences: pushState.subscriptions.get(subscription.endpoint).preferences });
        }
        if (route === '/api/push/unsubscribe' && method === 'POST') {
          const body = await bodyJson(req, 8_192);
          if (typeof body.endpoint !== 'string' || !body.endpoint.startsWith('https://')) throw bad('Invalid push endpoint');
          pushState.subscriptions.delete(body.endpoint);
          await savePushSubscriptions(pushState.file, pushState.subscriptions);
          return json(res, 200, { subscribed: false });
        }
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
        }
        if (op === 'cancel') { await adapter.cancel(id); return json(res, 200, { ok: true }); }
        if (op === 'decision') {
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
      const publicFiles = { '/': 'index.html', '/index.html': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css', '/sw.js': 'sw.js', '/manifest.json': 'manifest.json', '/icon.svg': 'icon.svg' };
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
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return { server, passFile, address: server.address(), close: () => new Promise((resolve) => {
    removeEventListener();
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
