import http from 'node:http';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { brotliCompress, gzip, constants as zlibConstants } from 'node:zlib';
import { promisify } from 'node:util';
import * as webPush from 'web-push';
import { JcodeAdapter } from './jcode.mjs';
import { collectDiagnostics, submitIssueReport } from './issue-report.mjs';
import { SECURITY_HEADERS, CONTENT_TYPES, bad, json, bodyJson, readCookie, intParam } from './http.mjs';
import { loadPassword, loadLoginSessions, loadPushState, normalizePushPreferences, normalizePushSubscription } from './store.mjs';
import { prepareAttachments, promptWithFiles, discardStagedFiles } from './attachments.mjs';
import { DEFAULT_PAGE, MAX_PAGE, MAX_DEPTH, pageFromPeek } from './history.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STATIC = path.join(ROOT, 'public');
const COOKIE_NAME = 'jcode_mobile_sid';
const NATIVE_ORIGINS = new Set(['capacitor://localhost', 'http://localhost', 'https://localhost']);
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;
const MAX_SEND_BODY_BYTES = 24 * 1024 * 1024;
const MAX_ISSUE_REPORTS_PER_HOUR = 5;
const MAX_TRACKED_CLIENTS = 10_000;
const REQUEST_TIMEOUT_MS = 30_000;
const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const VAPID_SUBJECT = 'https://github.com/1jehuang/jcode-mobile';
const STREAM_FIELDS = ['text', 'name', 'tool_name', 'description', 'request_id', 'status', 'provider', 'model', 'reasoning_effort', 'task_id', 'label', 'summary', 'message', 'call_id', 'output', 'error', 'exit_code', 'reason', 'stop_reason'];

const MIN_PASSWORD_LENGTH = 16;

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.json']);

/** Static files are fixed at startup, so each compressed variant is built once and kept in memory. */
function staticCache() {
  const cache = new Map();
  const tags = new Map();
  return async (file, acceptEncoding) => {
    if (!tags.has(file)) tags.set(file, fsp.readFile(file).then((raw) => `"${createHash('sha256').update(raw).digest('base64url').slice(0, 22)}"`).catch((error) => { tags.delete(file); throw error; }));
    const encoding = !COMPRESSIBLE.has(path.extname(file)) ? null : /\bbr\b/.test(acceptEncoding) ? 'br' : /\bgzip\b/.test(acceptEncoding) ? 'gzip' : null;
    const key = `${encoding}:${file}`;
    if (!cache.has(key)) {
      cache.set(key, (async () => {
        const bytes = await fsp.readFile(file);
        if (encoding === 'br') return brotli(bytes, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 9 } });
        if (encoding === 'gzip') return gzipAsync(bytes, { level: 9 });
        return bytes;
      })().catch((error) => { cache.delete(key); throw error; }));
    }
    return { encoding, etag: await tags.get(file), bytes: await cache.get(key) };
  };
}

const sha = (value) => createHash('sha256').update(value).digest();
const constantMatch = (a, b) => timingSafeEqual(sha(a), sha(b));

/** Only files that exist in public/ at startup are servable. Request paths never reach the filesystem. */
async function staticRoutes() {
  const routes = new Map();
  async function walk(directory, prefix) {
    for (const entry of await fsp.readdir(directory, { withFileTypes: true })) {
      const route = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(path.join(directory, entry.name), route);
      else if (CONTENT_TYPES[path.extname(entry.name)]) routes.set(route, path.join(directory, entry.name));
    }
  }
  await walk(STATIC, '');
  routes.set('/', path.join(STATIC, 'index.html'));
  return routes;
}

const header = (req, name) => (typeof req.headers[name] === 'string' ? req.headers[name].trim() : '');

/**
 * Who is connecting. Tailscale Serve adds Tailscale-User-Login for tailnet users and strips any
 * client-supplied copy. Funnel and other reverse proxies do not set it.
 */
function clientIdentity(req) {
  const login = header(req, 'tailscale-user-login').toLowerCase();
  const proxied = ['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'forwarded'].some((name) => header(req, name));
  return { login, proxied, key: login || header(req, 'x-forwarded-for').split(',')[0].trim() || req.socket.remoteAddress || '' };
}

/**
 * Reject proxied requests that are not from an identified tailnet user (Funnel, public proxies),
 * and, when an allowlist is configured, tailnet users not on it. Direct loopback requests pass.
 */
export function accessDenied(identity, { allowedUsers, allowAnonymousProxy }) {
  if (!identity.proxied && !identity.login) return null;
  if (!identity.login) return allowAnonymousProxy ? null : 'This server only accepts Tailscale Serve connections from signed-in tailnet users.';
  if (allowedUsers.size && !allowedUsers.has(identity.login)) return 'Your Tailscale account is not allowed to use this JCode Mobile server.';
  return null;
}

/** Fixed-window per-client counter, bounded so it cannot grow without limit. */
function rateLimiter({ limit, windowMs }) {
  const clients = new Map();
  return (key) => {
    const now = Date.now();
    if (clients.size > MAX_TRACKED_CLIENTS) {
      for (const [client, value] of clients) if (now - value.startedAt >= windowMs) clients.delete(client);
      while (clients.size > MAX_TRACKED_CLIENTS) clients.delete(clients.keys().next().value);
    }
    const current = clients.get(key);
    if (!current || now - current.startedAt >= windowMs) { clients.set(key, { startedAt: now, count: 1 }); return true; }
    if (current.count >= limit) return false;
    current.count++;
    return true;
  };
}

function requireMethod(adapter, method) {
  if (typeof adapter[method] !== 'function') throw bad('This JCode bridge does not support that action.', 501);
}

function stringField(body, name, { min = 1, max, label = name }) {
  const value = body[name];
  if (typeof value !== 'string' || value.trim().length < min || value.length > max) throw bad(`${label} must be ${min}–${max} characters`);
  return value.trim();
}

export async function createApp({ adapter = new JcodeAdapter(), configHome = path.join(os.homedir(), '.config', 'jcode-mobile'), port = 4173, host = '127.0.0.1', env = process.env } = {}) {
  const { password, passFile } = await loadPassword(configHome);
  if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`The access password in ${passFile} must be at least ${MIN_PASSWORD_LENGTH} characters. Delete the file to generate a strong one.`);
  const accessPolicy = {
    allowedUsers: new Set(String(env.JCODE_MOBILE_ALLOWED_USERS || '').split(',').map((user) => user.trim().toLowerCase()).filter(Boolean)),
    allowAnonymousProxy: env.JCODE_MOBILE_ALLOW_ANONYMOUS_PROXY === '1'
  };
  const logins = await loadLoginSessions(configHome);
  const push = await loadPushState(configHome);
  webPush.setVapidDetails(VAPID_SUBJECT, push.keys.publicKey, push.keys.privateKey);
  const publicFiles = await staticRoutes();
  const readStatic = staticCache();
  const loginFailures = new Map();
  const allowReport = rateLimiter({ limit: MAX_ISSUE_REPORTS_PER_HOUR, windowMs: 60 * 60_000 });
  const openStreams = new Set();
  const sessionLabels = new Map();

  async function notifyPush(event) {
    if (!['permission_request', 'turn_done'].includes(event?.ev) || typeof event.session_id !== 'string' || !push.subscriptions.size) return;
    const kind = event.ev === 'permission_request' ? 'review' : 'done';
    const label = sessionLabels.get(event.session_id) || 'JCode session';
    const payload = JSON.stringify({
      title: kind === 'review' ? `Review needed · ${label}` : `Response ready · ${label}`,
      body: kind === 'review' ? 'JCode is waiting for your permission.' : 'JCode has a new response or background update.',
      data: { url: `/?session=${encodeURIComponent(event.session_id)}`, sessionId: event.session_id },
      tag: `jcode-${event.session_id}-${kind}`
    });
    let changed = false;
    await Promise.all([...push.subscriptions.values()].map(async (entry) => {
      if (entry.preferences?.[kind] === false) return;
      try {
        const { preferences: _preferences, ...subscription } = entry;
        await webPush.sendNotification(subscription, payload, { TTL: 3600 });
        entry.lastUsedAt = Date.now();
        changed = true;
      } catch (error) {
        if ([404, 410].includes(error.statusCode)) { push.subscriptions.delete(entry.endpoint); changed = true; }
      }
    }));
    if (changed) await push.save().catch(() => {});
  }
  const removeEventListener = typeof adapter.onEvent === 'function' ? adapter.onEvent((event) => { void notifyPush(event); }) : () => {};

  async function findSession(id) {
    if (!ID_PATTERN.test(id)) throw bad('Invalid session ID');
    // Authorize only known session IDs rather than passing attacker-controlled values to the SDK.
    const session = typeof adapter.findSession === 'function'
      ? await adapter.findSession(id)
      : (await adapter.list()).find((candidate) => candidate.session_id === id);
    if (!session) throw bad('Session no longer exists; refresh the list', 404);
    return session;
  }

  async function sendLike(op, { id, session, body }) {
    if (typeof body.prompt !== 'string' || body.prompt.length > 15_000) throw bad('Prompt must be 0–15,000 characters');
    const prepared = await prepareAttachments(session, body.attachments);
    if (!body.prompt.trim() && !prepared.images.length && !prepared.files.length) throw bad('Add a message or attachment');
    const content = promptWithFiles(body.prompt, prepared);
    try {
      if (op === 'interrupt') { requireMethod(adapter, 'interrupt'); await adapter.interrupt(id, content, prepared.images, body.urgent === true); }
      else await adapter.send(id, content, prepared.images);
    } catch (error) {
      await discardStagedFiles(prepared);
      throw error;
    }
    return { files: prepared.files.map((file) => file.name) };
  }

  // GET /api/sessions/:id/:op
  const sessionQueries = {
    async info({ session }) { return { session }; },
    async history({ id, session, url }) {
      const limit = intParam(url, 'limit', { min: 1, max: MAX_PAGE, fallback: DEFAULT_PAGE });
      const before = intParam(url, 'before', { min: 0, max: MAX_DEPTH, fallback: 0 });
      if (typeof adapter.historyPage === 'function') return adapter.historyPage(id, { limit, before, session });
      if (typeof adapter.historyWithImages === 'function') {
        const { messages = [], images = [] } = await adapter.historyWithImages(id, limit + before);
        return { ...pageFromPeek(messages, { limit, before }), images: before ? [] : images.filter((image) => image?.data), mode: 'full' };
      }
      return { ...pageFromPeek(await adapter.history(id, limit + before), { limit, before }), mode: 'condensed' };
    },
    async runtime({ id }) {
      if (typeof adapter.runtime !== 'function') return { runtime: { available: false, reason: 'Runtime usage is not supported by this JCode bridge.' } };
      return { runtime: await adapter.runtime(id) };
    },
    async settings({ id }) {
      if (typeof adapter.settings !== 'function') return { settings: { available: false, reason: 'Model selection is not supported by this JCode bridge.' } };
      return { settings: await adapter.settings(id) };
    },
    async todos({ id }) { requireMethod(adapter, 'todos'); return { todos: await adapter.todos(id) }; },
    async files({ id, url }) {
      requireMethod(adapter, 'findFiles');
      const query = (url.searchParams.get('q') || '').slice(0, 200);
      return { paths: await adapter.findFiles(id, query, intParam(url, 'limit', { min: 1, max: 200, fallback: 60 })) };
    },
    async file({ id, url }) {
      requireMethod(adapter, 'readFile');
      const filePath = url.searchParams.get('path') || '';
      if (!filePath || filePath.length > 1000 || filePath.includes('\0')) throw bad('Invalid file path');
      return { file: await adapter.readFile(id, filePath, 256 * 1024) };
    },
    async search({ id, url }) {
      requireMethod(adapter, 'searchText');
      const query = (url.searchParams.get('q') || '').trim();
      if (!query || query.length > 200) throw bad('Search text must be 1–200 characters');
      return { matches: await adapter.searchText(id, query, { limit: 100 }) };
    }
  };

  // POST /api/sessions/:id/:op. Each handler returns extra fields for `{ ok: true }`.
  const sessionCommands = {
    send: { maxBytes: MAX_SEND_BODY_BYTES, run: (context) => sendLike('send', context) },
    interrupt: { maxBytes: MAX_SEND_BODY_BYTES, run: (context) => sendLike('interrupt', context) },
    async settings({ id, body }) {
      const hasModel = Object.hasOwn(body, 'model');
      const hasEffort = Object.hasOwn(body, 'effort');
      if (!hasModel && !hasEffort) throw bad('Choose a model or reasoning effort');
      if (hasModel && (typeof body.model !== 'string' || body.model.length < 1 || body.model.length > 300)) throw bad('Invalid model');
      if (hasEffort && (typeof body.effort !== 'string' || body.effort.length < 1 || body.effort.length > 40)) throw bad('Invalid reasoning effort');
      if (hasModel) { requireMethod(adapter, 'setModel'); await adapter.setModel(id, body.model); }
      if (hasEffort) { requireMethod(adapter, 'setEffort'); await adapter.setEffort(id, body.effort); }
    },
    async cancel({ id }) { await adapter.cancel(id); },
    async decision({ id, body }) {
      if (!['allow', 'deny'].includes(body.decision) || typeof body.request_id !== 'string' || body.request_id.length > 150) throw bad('Invalid decision');
      await adapter.decision(id, body.request_id, body.decision);
    },
    async rename({ id, body }) { await adapter.rename(id, stringField(body, 'title', { max: 100, label: 'Title' })); },
    async compact({ id }) { requireMethod(adapter, 'compact'); const message = await adapter.compact(id); return { message: typeof message === 'string' ? message : 'Compaction scheduled' }; },
    async fork({ id }) { requireMethod(adapter, 'fork'); return { session: await adapter.fork(id) }; },
    async clear({ id }) { requireMethod(adapter, 'clear'); await adapter.clear(id); },
    async archive({ id }) { requireMethod(adapter, 'archive'); await adapter.archive(id); },
    async restore({ id }) { requireMethod(adapter, 'restore'); await adapter.restore(id); },
    async save({ id, body }) { requireMethod(adapter, 'setSaved'); await adapter.setSaved(id, body.saved !== false); },
    async 'background-tool'({ id }) { requireMethod(adapter, 'backgroundTool'); return { result: await adapter.backgroundTool(id) }; },
    async 'cancel-queued'({ id }) { requireMethod(adapter, 'cancelQueued'); await adapter.cancelQueued(id); },
    async 'rewind-undo'({ id }) { requireMethod(adapter, 'rewindUndo'); await adapter.rewindUndo(id); }
  };

  async function streamSession(req, res, id) {
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 3000\n: connected\n\n');
    const emit = (event) => {
      if (res.writableEnded) return;
      const sanitized = { ev: event.ev, session_id: id };
      for (const field of STREAM_FIELDS) if (typeof event[field] === 'string') sanitized[field] = event[field].slice(0, 24_000);
      if (Number.isFinite(event.percent)) sanitized.percent = event.percent;
      if (typeof event.done === 'boolean') sanitized.done = event.done;
      try {
        res.write(`data: ${JSON.stringify(sanitized)}\n\n`);
        if (event.ev === 'stream_error') res.end(); // EventSource reconnects with backoff on the client.
      } catch { /* disconnected */ }
    };
    const heartbeat = setInterval(() => { if (!res.writableEnded) res.write(': keepalive\n\n'); }, 20_000);
    let release = () => {};
    const close = () => { clearInterval(heartbeat); release(); openStreams.delete(close); };
    openStreams.add(close);
    res.on('close', close);
    release = await adapter.listen(id, emit);
    if (res.destroyed || res.writableEnded) close();
  }

  async function sendHistoryImage(res, { id, url }) {
    requireMethod(adapter, 'historyImage');
    const image = await adapter.historyImage(id, intParam(url, 'm', { min: 0, max: 50_000_000, fallback: 0 }), intParam(url, 'k', { min: 0, max: 1000, fallback: 0 }));
    if (!image) throw bad('Image not found', 404);
    const bytes = Buffer.from(image.data, 'base64');
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': image.media_type, 'Content-Length': bytes.length, 'Cache-Control': 'private, max-age=3600' });
    res.end(bytes);
  }

  async function handleSession(req, res, url, id, op) {
    const session = await findSession(id);
    const context = { id, session, url };
    if (req.method === 'GET') {
      if (op === 'stream') return streamSession(req, res, id);
      if (op === 'image') return sendHistoryImage(res, context);
      const query = sessionQueries[op];
      if (!query) throw bad('Unknown API route', 404);
      return json(res, 200, await query(context));
    }
    if (req.method !== 'POST') throw bad('Method not allowed', 405);
    const command = sessionCommands[op];
    if (!command) throw bad('Unknown operation', 404);
    const run = typeof command === 'function' ? command : command.run;
    context.body = await bodyJson(req, command.maxBytes ?? 16_384);
    return json(res, 200, { ok: true, ...(await run(context) || {}) });
  }

  function cookieHeader(value, maxAge, req, nativeOrigin) {
    const secure = req.headers['x-forwarded-proto'] === 'https' || nativeOrigin;
    return `${COOKIE_NAME}=${value}; HttpOnly; SameSite=${nativeOrigin ? 'None' : 'Strict'}; Path=/; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
  }

  async function login(req, res, nativeOrigin) {
    // Behind Tailscale Serve every socket is loopback, so lock out per tailnet user instead.
    const ip = clientIdentity(req).key;
    if (loginFailures.size > MAX_TRACKED_CLIENTS) {
      for (const [key, value] of loginFailures) if (Date.now() >= value.after) loginFailures.delete(key);
      while (loginFailures.size > MAX_TRACKED_CLIENTS) loginFailures.delete(loginFailures.keys().next().value);
    }
    const prior = loginFailures.get(ip) || { count: 0, after: 0 };
    if (prior.count >= 6 && Date.now() < prior.after) throw bad('Too many attempts. Retry later.', 429);
    const body = await bodyJson(req);
    if (typeof body.password !== 'string' || !constantMatch(body.password, password)) {
      loginFailures.set(ip, { count: prior.count + 1, after: Date.now() + 15 * 60_000 });
      throw bad('Incorrect access password', 401);
    }
    loginFailures.delete(ip);
    const token = randomBytes(32).toString('base64url');
    logins.sessions.set(sha(token).toString('hex'), { createdAt: Date.now(), expiresAt: Date.now() + SESSION_MAX_AGE_MS });
    await logins.save();
    return json(res, 200, { authenticated: true }, { 'Set-Cookie': cookieHeader(token, SESSION_MAX_AGE_MS / 1000, req, nativeOrigin) });
  }

  async function issueReport(req, res) {
    const body = await bodyJson(req, 20_000);
    const title = stringField(body, 'title', { min: 3, max: 160, label: 'Title' });
    const description = stringField(body, 'description', { min: 10, max: 10_000, label: 'Description' });
    if (body.session_id !== undefined && (typeof body.session_id !== 'string' || !ID_PATTERN.test(body.session_id))) throw bad('Invalid session ID');
    if (!allowReport(clientIdentity(req).key)) throw bad('Too many issue reports. Retry later.', 429);
    const selectedSession = body.session_id ? `\nSelected session: ${body.session_id}` : '';
    const diagnostics = `${await collectDiagnostics(configHome)}${selectedSession}`.slice(0, 50_000);
    return json(res, 201, await submitIssueReport({ configHome, title, description, diagnostics }));
  }

  async function handleApi(req, res, url) {
    const { pathname: route } = url;
    const method = req.method;
    if (route === '/api/sessions' && method === 'GET') {
      const limit = intParam(url, 'limit', { min: 1, max: 2000, fallback: 300 });
      const options = { limit, includeArchived: url.searchParams.get('archived') === '1' };
      const sessions = await (adapter.listWithActivity ? adapter.listWithActivity(options) : adapter.list(options));
      for (const session of sessions) if (typeof session?.session_id === 'string') sessionLabels.set(session.session_id, session.title || session.agent_label || 'JCode session');
      return json(res, 200, { sessions, limit });
    }
    if (route === '/api/sessions' && method === 'POST') {
      const body = await bodyJson(req);
      if (typeof body.path !== 'string' || !path.isAbsolute(body.path) || body.path.length > 1000) throw bad('Enter an absolute working-directory path');
      if (!(await fsp.stat(body.path).catch(() => null))?.isDirectory()) throw bad('Working directory not found');
      adapter.forgetCatalog?.();
      return json(res, 201, { session: await adapter.start('', body.path) });
    }
    if (route === '/api/push/config' && method === 'GET') {
      const endpoint = url.searchParams.get('endpoint');
      const existing = endpoint ? push.subscriptions.get(endpoint) : null;
      return json(res, 200, { available: true, publicKey: push.keys.publicKey, public_key: push.keys.publicKey, subscribed: !!existing, preferences: existing?.preferences || normalizePushPreferences() });
    }
    if (route === '/api/push/subscribe' && method === 'POST') {
      const body = await bodyJson(req, 32_768);
      const subscription = normalizePushSubscription(body.subscription || body);
      push.subscriptions.set(subscription.endpoint, { ...subscription, preferences: normalizePushPreferences(body.preferences), createdAt: push.subscriptions.get(subscription.endpoint)?.createdAt || Date.now(), lastUsedAt: Date.now() });
      await push.save();
      return json(res, 200, { subscribed: true, preferences: push.subscriptions.get(subscription.endpoint).preferences });
    }
    if (route === '/api/push/unsubscribe' && method === 'POST') {
      const body = await bodyJson(req, 8_192);
      if (typeof body.endpoint !== 'string' || !body.endpoint.startsWith('https://')) throw bad('Invalid push endpoint');
      push.subscriptions.delete(body.endpoint);
      await push.save();
      return json(res, 200, { subscribed: false });
    }
    if (route === '/api/issue-report/diagnostics' && method === 'GET') return json(res, 200, { diagnostics: await collectDiagnostics(configHome) });
    if (route === '/api/issue-report' && method === 'POST') return issueReport(req, res);
    const match = route.match(/^\/api\/sessions\/([^/]+)\/([a-z-]+)$/);
    if (!match) return json(res, 404, { error: 'Unknown API route' });
    return handleSession(req, res, url, decodeURIComponent(match[1]), match[2]);
  }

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
        if (method === 'OPTIONS' && route.startsWith('/api/')) return json(res, 204, null);
      }
      if (method === 'POST' && !nativeOrigin) {
        let originHost = '';
        try { originHost = new URL(origin).host; } catch { /* fail closed */ }
        // Tailscale Serve may preserve Host or forward the external HTTPS host.
        const allowedHosts = [req.headers.host];
        if (req.headers['x-forwarded-proto'] === 'https' && typeof req.headers['x-forwarded-host'] === 'string') allowedHosts.push(req.headers['x-forwarded-host']);
        if (!originHost || !allowedHosts.includes(originHost)) throw bad('Cross-origin request denied', 403);
      }
      const denied = accessDenied(clientIdentity(req), accessPolicy);
      if (denied) return json(res, 403, { error: denied });
      if ((route === '/healthz' || route === '/readyz') && (method === 'GET' || method === 'HEAD')) return json(res, 200, { ok: true, service: 'jcode-mobile' });
      const cookie = readCookie(req, COOKIE_NAME);
      const cookieHash = cookie && /^[A-Za-z0-9_-]{20,256}$/.test(cookie) ? sha(cookie).toString('hex') : null;
      const login_ = cookieHash ? logins.sessions.get(cookieHash) : null;
      const authenticated = !!login_ && login_.expiresAt > Date.now();
      if (login_ && !authenticated) { logins.sessions.delete(cookieHash); await logins.save(); }
      if (route === '/api/auth' && method === 'GET') return json(res, 200, { authenticated });
      if (route === '/api/login' && method === 'POST') return await login(req, res, nativeOrigin);
      if (route === '/api/logout' && method === 'POST') {
        if (cookieHash && logins.sessions.delete(cookieHash)) await logins.save();
        return json(res, 200, { authenticated: false }, { 'Set-Cookie': cookieHeader('', 0, req, nativeOrigin) });
      }
      if (route.startsWith('/api/')) {
        if (!authenticated) return json(res, 401, { error: 'Sign in to your local JCode Mobile dashboard.' });
        return await handleApi(req, res, url);
      }
      if (method !== 'GET' && method !== 'HEAD') throw bad('Method not allowed', 405);
      const file = publicFiles.get(route);
      if (!file) throw bad('Not found', 404);
      const { encoding, etag, bytes } = await readStatic(file, String(req.headers['accept-encoding'] || ''));
      const cacheControl = route.startsWith('/vendor/') ? 'public, max-age=604800' : 'no-cache';
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ...SECURITY_HEADERS, ETag: etag, Vary: 'Accept-Encoding', 'Cache-Control': cacheControl });
        return res.end();
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': CONTENT_TYPES[path.extname(file)],
        'Content-Length': bytes.length,
        Vary: 'Accept-Encoding',
        ETag: etag,
        // Vendored libraries only change with a dependency update; app files revalidate every load.
        'Cache-Control': cacheControl,
        ...(encoding ? { 'Content-Encoding': encoding } : {})
      });
      res.end(method === 'HEAD' ? undefined : bytes);
    } catch (error) {
      if (res.headersSent) { if (!res.writableEnded) res.end(); return; }
      const status = Number.isInteger(error.status) ? error.status : 502;
      // Avoid dumping local socket/credential paths into the mobile UI.
      json(res, status, { error: status === 502 ? 'JCode bridge is unavailable or incompatible. Check jcode api-bridge on your laptop.' : error.message });
    }
  }

  const server = http.createServer(handler);
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return {
    server,
    passFile,
    address: server.address(),
    close: () => new Promise((resolve) => {
      removeEventListener();
      for (const close of openStreams) close();
      Promise.resolve(adapter.close?.()).finally(() => { server.close(resolve); server.closeAllConnections?.(); });
    })
  };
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
