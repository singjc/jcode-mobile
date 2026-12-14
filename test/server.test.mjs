import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';

async function fixture({ env = {} } = {}) {
  const configHome = await mkdtemp(path.join(os.tmpdir(), 'jcode-mobile-test-'));
  const called = [];
  const adapter = {
    list: async () => [{ session_id: 's-1', title: 'OpenMS', status: 'idle', working_dir: '/tmp' }],
    history: async (id) => [{ role: 'user', content: '<script>safe text</script>' }],
    historyWithImages: async (id) => ({ messages: [{ role: 'user', content: '<script>safe text</script>' }], images: [] }),
    runtime: async (id) => ({ available: true, provider: 'demo', model: `model-${id}`, available_routes: 2, route_count: 3, tracked_turns: 4, selected_turns: 5, token_usage: { input: 120, output: 45, turns: 1 }, limits: null, limits_note: 'Not reported by fixture bridge' }),
    settings: async () => ({ available: true, models: [{ id: 'demo/model-a', provider: 'demo', available: true }, { id: 'anthropic/model-b', provider: 'anthropic', available: true }], current_model: 'demo/model-a', current_provider: 'demo', current_effort: null, effort_options: ['minimal', 'low', 'medium', 'high'], supports_model: true, supports_effort: true }),
    setModel: async (id, model) => called.push(['setModel', id, model]),
    setEffort: async (id, effort) => called.push(['setEffort', id, effort]),
    listen: async (_id, emit) => {
      emit({ ev: 'text_delta', text: 'Hello' });
      emit({ ev: 'tool_exec', call_id: 'call-1', output: 'tool output', secret: 'must not pass' });
      emit({ ev: 'background_progress', task_id: 'task-1', label: 'Tests', summary: 'Running tests', percent: 42, done: false });
      return () => called.push(['unlisten']);
    },
    send: async (id, prompt, images = []) => called.push(images.length ? ['send', id, prompt, images] : ['send', id, prompt]),
    cancel: async (id) => called.push(['cancel', id]),
    decision: async (id, rid, val) => called.push(['decision', id, rid, val]),
    rename: async (id, title) => called.push(['rename', id, title]),
    start: async (_ignored, p) => { called.push(['new', p]); return { session_id: 's-2' }; }
  };
  const app = await createApp({ adapter, configHome, port: 0, env });
  const base = `http://127.0.0.1:${app.address.port}`;
  const password = (await readFile(app.passFile, 'utf8')).trim();
  const close = async () => { await app.close(); await rm(configHome, { recursive: true, force: true }); };
  const post = (url, payload, cookie = '', origin = base) => fetch(base + url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie }, body: JSON.stringify(payload)
  });
  return { ...app, adapter, called, base, password, close, post };
}

test('private by default; password persists in owner-only file', async () => {
  const app = await fixture();
  try {
    const unauth = await fetch(app.base + '/api/sessions');
    assert.equal(unauth.status, 401);
    const auth = await fetch(app.base + '/api/auth');
    assert.equal((await auth.json()).authenticated, false);
    const mode = (await import('node:fs')).statSync(app.passFile).mode & 0o777;
    assert.equal(mode, 0o600);
    const invalid = await app.post('/api/login', { password: 'invalid' });
    assert.equal(invalid.status, 401);
  } finally { await app.close(); }
});

test('exposes hardened health responses and bounds report submissions', async () => {
  const app = await fixture();
  try {
    const ready = await fetch(app.base + '/readyz');
    assert.equal(ready.status, 200);
    assert.equal((await ready.json()).ok, true);
    assert.equal(ready.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(ready.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.match(ready.headers.get('permissions-policy'), /camera=\(\)/);

    const oversized = await fetch(app.base + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: app.base },
      body: JSON.stringify({ password: 'x'.repeat(20_000) })
    });
    assert.equal(oversized.status, 413);

    const login = await app.post('/api/login', { password: app.password });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    for (let i = 0; i < 5; i++) {
      const report = await app.post('/api/issue-report', { title: `Report ${i}`, description: 'A sufficiently detailed report.' }, cookie);
      assert.equal(report.status, 201);
    }
    const limited = await app.post('/api/issue-report', { title: 'Report six', description: 'A sufficiently detailed report.' }, cookie);
    assert.equal(limited.status, 429);
  } finally { await app.close(); }
});

test('creates independent persistent sessions and revokes only the logged-out token', async () => {
  const app = await fixture();
  try {
    const first = await app.post('/api/login', { password: app.password });
    const second = await app.post('/api/login', { password: app.password });
    const firstCookie = first.headers.get('set-cookie').split(';')[0];
    const secondCookie = second.headers.get('set-cookie').split(';')[0];
    assert.notEqual(firstCookie, secondCookie);
    const sessionsFile = path.join(path.dirname(app.passFile), 'sessions.json');
    const stored = await readFile(sessionsFile, 'utf8');
    assert.doesNotMatch(stored, new RegExp(firstCookie.split('=')[1]));
    assert.doesNotMatch(stored, new RegExp(secondCookie.split('=')[1]));
    const logout = await app.post('/api/logout', {}, firstCookie);
    assert.equal(logout.status, 200);
    const revoked = await fetch(app.base + '/api/auth', { headers: { Cookie: firstCookie } });
    assert.deepEqual(await revoked.json(), { authenticated: false });
    const remaining = await fetch(app.base + '/api/auth', { headers: { Cookie: secondCookie } });
    assert.deepEqual(await remaining.json(), { authenticated: true });
  } finally {
    await app.close();
  }
});
test('supports credentialed native app login without widening browser CORS', async () => {
  const app = await fixture();
  try {
    const origin = 'https://localhost';
    const preflight = await fetch(app.base + '/api/auth', {
      method: 'OPTIONS',
      headers: { Origin: origin, 'Access-Control-Request-Method': 'GET' }
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
    assert.equal(preflight.headers.get('access-control-allow-credentials'), 'true');

    const login = await app.post('/api/login', { password: app.password }, '', origin);
    assert.equal(login.status, 200);
    assert.equal(login.headers.get('access-control-allow-origin'), origin);
    assert.equal(login.headers.get('access-control-allow-credentials'), 'true');
    assert.match(login.headers.get('set-cookie'), /SameSite=None/);
    assert.match(login.headers.get('set-cookie'), /Secure/);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const logout = await app.post('/api/logout', {}, cookie, origin);
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie'), /SameSite=None/);
    assert.match(logout.headers.get('set-cookie'), /Secure/);

    const androidOrigin = 'http://localhost';
    const androidPreflight = await fetch(app.base + '/api/auth', {
      method: 'OPTIONS',
      headers: { Origin: androidOrigin, 'Access-Control-Request-Method': 'GET' }
    });
    assert.equal(androidPreflight.status, 204);
    assert.equal(androidPreflight.headers.get('access-control-allow-origin'), androidOrigin);
    const androidLogin = await app.post('/api/login', { password: app.password }, '', androidOrigin);
    assert.equal(androidLogin.status, 200);
    assert.equal(androidLogin.headers.get('access-control-allow-origin'), androidOrigin);

    const browserOrigin = 'https://not-the-workstation.example';
    const denied = await app.post('/api/login', { password: app.password }, '', browserOrigin);
    assert.equal(denied.status, 403);
  } finally { await app.close(); }
});

test('authenticated workflow: list, history, send, permission, stop, rename, new', async () => {
  const app = await fixture();
  try {
    const login = await app.post('/api/login', { password: app.password });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.match(cookie, /jcode_mobile_sid=/);
    const headers = { Cookie: cookie };
    const list = await fetch(app.base + '/api/sessions', { headers });
    assert.equal((await list.json()).sessions[0].title, 'OpenMS');
    const history = await fetch(app.base + '/api/sessions/s-1/history', { headers });
    assert.equal((await history.json()).messages[0].content, '<script>safe text</script>');
    const runtime = await fetch(app.base + '/api/sessions/s-1/runtime', { headers });
    assert.deepEqual((await runtime.json()).runtime, { available: true, provider: 'demo', model: 'model-s-1', available_routes: 2, route_count: 3, tracked_turns: 4, selected_turns: 5, token_usage: { input: 120, output: 45, turns: 1 }, limits: null, limits_note: 'Not reported by fixture bridge' });
    const settings = await fetch(app.base + '/api/sessions/s-1/settings', { headers });
    assert.equal((await settings.json()).settings.current_provider, 'demo');
    assert.equal((await app.post('/api/sessions/s-1/settings', { model: 'anthropic/model-b' }, cookie)).status, 200);
    assert.equal((await app.post('/api/sessions/s-1/settings', { effort: 'high' }, cookie)).status, 200);
    assert.equal((await app.post('/api/sessions/s-1/send', { prompt: 'continue' }, cookie)).status, 200);
    assert.equal((await app.post('/api/sessions/s-1/cancel', {}, cookie)).status, 200);
    assert.equal((await app.post('/api/sessions/s-1/decision', { request_id: 'r1', decision: 'deny' }, cookie)).status, 200);
    assert.equal((await app.post('/api/sessions/s-1/rename', { title: 'Reader' }, cookie)).status, 200);
    assert.equal((await app.post('/api/sessions', { path: '/tmp' }, cookie)).status, 201);
    assert.deepEqual(app.called, [['setModel','s-1','anthropic/model-b'],['setEffort','s-1','high'],['send','s-1','continue'],['cancel','s-1'],['decision','s-1','r1','deny'],['rename','s-1','Reader'],['new','/tmp']]);
    assert.equal((await app.post('/api/sessions/s-1/decision', { request_id: 'r2', decision: 'allow_always' }, cookie)).status, 400);
    assert.equal((await app.post('/api/sessions/s-1/send', { prompt: 'x'.repeat(16_000) }, cookie)).status, 400);
    assert.equal((await app.post('/api/sessions/invalid/cancel', {}, cookie)).status, 404);
    assert.equal((await app.post('/api/sessions/s-1/cancel', {}, cookie, 'https://evil.example')).status, 403);
    const logout = await app.post('/api/logout', {}, cookie); assert.equal(logout.status, 200);
  } finally { await app.close(); }
});

test('provides opt-in push configuration and subscription lifecycle', async () => {
  const app = await fixture();
  try {
    const denied = await fetch(app.base + '/api/push/config');
    assert.equal(denied.status, 401);
    const login = await app.post('/api/login', { password: app.password });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const config = await fetch(app.base + '/api/push/config', { headers: { Cookie: cookie } });
    assert.equal(config.status, 200);
    const pushConfig = await config.json();
    assert.equal(pushConfig.available, true);
    assert.equal(typeof pushConfig.publicKey, 'string');
    assert.equal(pushConfig.publicKey.length > 20, true);
    assert.deepEqual(pushConfig.preferences, { review: true, done: true });

    const subscription = {
      endpoint: 'https://push.example.test/subscription-1',
      expirationTime: null,
      keys: { p256dh: 'public-key', auth: 'auth-key' }
    };
    const subscribed = await app.post('/api/push/subscribe', subscription, cookie);
    assert.equal(subscribed.status, 200);
    assert.deepEqual((await subscribed.json()).preferences, { review: true, done: true });
    const subscribedConfig = await fetch(`${app.base}/api/push/config?endpoint=${encodeURIComponent(subscription.endpoint)}`, { headers: { Cookie: cookie } });
    assert.equal((await subscribedConfig.json()).subscribed, true);

    const unsubscribed = await app.post('/api/push/unsubscribe', { endpoint: subscription.endpoint }, cookie);
    assert.equal(unsubscribed.status, 200);
    const finalConfig = await fetch(`${app.base}/api/push/config?endpoint=${encodeURIComponent(subscription.endpoint)}`, { headers: { Cookie: cookie } });
    assert.equal((await finalConfig.json()).subscribed, false);

    const nativeRoute = await fetch(app.base + '/api/push/native-status', { headers: { Cookie: cookie } });
    assert.equal(nativeRoute.status, 404);
  } finally { await app.close(); }
});

test('issue reports require authentication and return a redacted GitHub fallback', async () => {
  const app = await fixture();
  try {
    const denied = await app.post('/api/issue-report', { title: 'Broken button', description: 'The button does not work.' });
    assert.equal(denied.status, 401);
    const login = await app.post('/api/login', { password: app.password });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const invalid = await app.post('/api/issue-report', { title: 'x', description: 'short' }, cookie);
    assert.equal(invalid.status, 400);
    const report = await app.post('/api/issue-report', { title: 'Broken button', description: 'token=ghp_secret123 and the action fails.', diagnostics: 'working_dir=/home/private password=hidden' }, cookie);
    assert.equal(report.status, 201);
    const result = await report.json();
    assert.equal(result.submitted, false);
    assert.match(result.reportId, /./);
  } finally { await app.close(); }
});

test('accepts image attachments and stages other files inside the session workspace', async () => {
  const configHome = await mkdtemp(path.join(os.tmpdir(), 'jcode-mobile-upload-test-'));
  const workdir = await mkdtemp(path.join(os.tmpdir(), 'jcode-mobile-upload-work-'));
  const calls = [];
  const adapter = {
    list: async () => [{ session_id: 'upload-1', title: 'Uploads', status: 'idle', working_dir: workdir }],
    historyWithImages: async () => ({ messages: [{ role: 'user', content: 'old figure' }], images: [{ media_type: 'image/png', data: 'aGk=', label: 'old.png', history_message_index: 0 }] }),
    send: async (id, prompt, images) => calls.push({ id, prompt, images })
  };
  const app = await createApp({ adapter, configHome, port: 0 });
  const base = `http://127.0.0.1:${app.address.port}`;
  try {
    const password = (await readFile(app.passFile, 'utf8')).trim();
    const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ password }) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const history = await fetch(base + '/api/sessions/upload-1/history', { headers: { Cookie: cookie } });
    assert.deepEqual((await history.json()).images, [{ media_type: 'image/png', data: 'aGk=', label: 'old.png', history_message_index: 0 }]);
    const image = Buffer.from('hi').toString('base64');
    const file = Buffer.from('name,value\nexample,1\n').toString('base64');
    const send = await fetch(base + '/api/sessions/upload-1/send', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, Cookie: cookie },
      body: JSON.stringify({ prompt: 'Inspect these', attachments: [
        { name: 'figure.png', type: 'image/png', data: image },
        { name: '../table.csv', type: 'text/csv', data: file }
      ] })
    });
    assert.equal(send.status, 200);
    assert.deepEqual(calls[0].images, [['image/png', image]]);
    assert.match(calls[0].prompt, /Inspect these/);
    assert.match(calls[0].prompt, /Attached file "table.csv" is available at \.jcode-mobile-uploads\//);
    const stored = await readdir(path.join(workdir, '.jcode-mobile-uploads'));
    assert.equal(stored.length, 1);
    assert.deepEqual(await readFile(path.join(workdir, '.jcode-mobile-uploads', stored[0]), 'utf8'), 'name,value\nexample,1\n');
  } finally {
    await app.close();
    await rm(configHome, { recursive: true, force: true });
    await rm(workdir, { recursive: true, force: true });
  }
});

test('stream provides server-sent events and no authentication bypass', async () => {
  const app = await fixture();
  try {
    const denied = await fetch(app.base + '/api/sessions/s-1/stream'); assert.equal(denied.status, 401);
    const login = await app.post('/api/login', { password: app.password });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const controller = new AbortController();
    const stream = await fetch(app.base + '/api/sessions/s-1/stream', { headers: { Cookie: cookie }, signal: controller.signal });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type'), /text\/event-stream/);
    const reader = stream.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /retry: \d+/);
    assert.match(first, /connected/);
    assert.match(first, /call-1/);
    assert.match(first, /tool output/);
    assert.match(first, /task-1/);
    assert.match(first, /Running tests/);
    assert.match(first, /42/);
    assert.doesNotMatch(first, /must not pass/);
    controller.abort();
  } finally { await app.close(); }
});

test('keeps the authenticated browser session across Mobile service restarts', async () => {
  const configHome = await mkdtemp(path.join(os.tmpdir(), 'jcode-mobile-session-test-'));
  const adapter = { list: async () => [] };
  let cookie;
  try {
    const first = await createApp({ adapter, configHome, port: 0 });
    const firstBase = `http://127.0.0.1:${first.address.port}`;
    const password = (await readFile(first.passFile, 'utf8')).trim();
    const login = await fetch(firstBase + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: firstBase },
      body: JSON.stringify({ password })
    });
    assert.equal(login.status, 200);
    cookie = login.headers.get('set-cookie').split(';')[0];
    await first.close();

    const second = await createApp({ adapter, configHome, port: 0 });
    try {
      const auth = await fetch(`http://127.0.0.1:${second.address.port}/api/auth`, { headers: { Cookie: cookie } });
      assert.deepEqual(await auth.json(), { authenticated: true });
    } finally {
      await second.close();
    }
  } finally {
    await rm(configHome, { recursive: true, force: true });
  }
});

test('serves fixed static files without directory traversal', async () => {
  const app = await fixture();
  try {
    const health = await fetch(app.base + '/healthz');
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, service: 'jcode-mobile' });
    const healthHead = await fetch(app.base + '/healthz', { method: 'HEAD' });
    assert.equal(healthHead.status, 200);
    const page = await fetch(app.base + '/');
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /JCode Mobile/);
    assert.match(html, /<script type="module" src="\/js\/main\.js">/);
    for (const id of ['toggle-password', 'endpoint-setup', 'endpoint-form', 'endpoint-forget', 'endpoint-settings', 'login-endpoint-settings',
      'session-list', 'transcript', 'composer', 'prompt', 'send', 'stop', 'file-upload', 'attachment-list', 'command-suggestions', 'session-menu',
      'model-controls', 'model-select', 'effort-select', 'model-filter', 'usage-model', 'todos-dialog', 'files-dialog', 'settings-dialog',
      'pref-enter-sends', 'pref-expand-work', 'pref-archived', 'notification-toggle', 'report-dialog', 'report-issue', 'new-dialog', 'ask-dialog']) {
      assert.match(html, new RegExp(`id="${id}"`), id);
    }
    for (const filter of ['all', 'connected', 'running', 'approval']) assert.match(html, new RegExp(`data-filter="${filter}"`));
    assert.match(html, /enterkeyhint="enter"/);
    assert.equal((await fetch(app.base + '/app.js')).status, 404);
    const modules = ['main', 'api', 'state', 'dom', 'markdown', 'messages', 'sessions', 'chat', 'composer', 'panels'];
    let script = '';
    for (const name of modules) {
      const response = await fetch(`${app.base}/js/${name}.js`);
      assert.equal(response.status, 200, name);
      assert.match(response.headers.get('content-type') || '', /javascript/, name);
      script += await response.text();
    }
    assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|document\.write/);
    assert.doesNotMatch(script, /capacitorPush|registerNativePushWithServer|pushNotificationActionPerformed|api\/push\/native-status/);
    assert.match(script, /jcode-mobile-endpoint/);
    assert.match(script, /withCredentials/);
    assert.match(script, /api\/push\/subscribe/);
    assert.match(script, /backButton/);
    assert.match(script, /Could not reach the saved workstation address/);
    assert.match(script, /history\.pushState/);
    assert.match(script, /stream_unavailable/);
    const style = await (await fetch(app.base + '/style.css')).text();
    for (const selector of ['.markdown-content', '.markdown-code', '.markdown-table-wrap', '.code-head', '.activity', '.step-output', '.composer', '.send-btn', 'dialog.sheet', '.chat-figure', '.session-row']) {
      assert.ok(style.includes(selector), selector);
    }
    const serviceWorker = await fetch(app.base + '/sw.js');
    assert.equal(serviceWorker.status, 200);
    assert.match(await serviceWorker.text(), /showNotification/);
    const file = await fetch(app.base + '/package.json'); assert.equal(file.status, 404);
    const badRoute = await fetch(app.base + '/src/server.mjs'); assert.equal(badRoute.status, 404);
  } finally { await app.close(); }
});

test('only identified tailnet users may connect through a proxy', async () => {
  const app = await fixture({ env: { JCODE_MOBILE_ALLOWED_USERS: 'Owner@Example.com' } });
  const get = (headers) => fetch(app.base + '/api/auth', { headers });
  try {
    assert.equal((await get({})).status, 200, 'direct loopback requests are allowed');
    const funnel = await get({ 'X-Forwarded-For': '203.0.113.9', 'X-Forwarded-Proto': 'https' });
    assert.equal(funnel.status, 403, 'anonymous proxied requests (Funnel) are refused');
    assert.match((await funnel.json()).error, /Tailscale Serve/);
    assert.equal((await get({ 'X-Forwarded-For': '100.64.0.2', 'Tailscale-User-Login': 'stranger@example.com' })).status, 403);
    assert.equal((await get({ 'X-Forwarded-For': '100.64.0.2', 'Tailscale-User-Login': 'owner@example.com' })).status, 200);
    assert.equal((await fetch(app.base + '/healthz', { headers: { 'X-Forwarded-For': '203.0.113.9' } })).status, 403);
  } finally { await app.close(); }
});

test('anonymous proxies can be allowed explicitly; any tailnet user passes without an allowlist', async () => {
  const open = await fixture({ env: { JCODE_MOBILE_ALLOW_ANONYMOUS_PROXY: '1' } });
  try { assert.equal((await fetch(open.base + '/api/auth', { headers: { 'X-Forwarded-For': '203.0.113.9' } })).status, 200); }
  finally { await open.close(); }
  const tailnet = await fixture();
  try { assert.equal((await fetch(tailnet.base + '/api/auth', { headers: { 'X-Forwarded-For': '100.64.0.2', 'Tailscale-User-Login': 'anyone@example.com' } })).status, 200); }
  finally { await tailnet.close(); }
});

test('login lockout is per tailnet user, not shared by every proxied request', async () => {
  const app = await fixture();
  const attempt = (user, password = 'wrong-password') => fetch(app.base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: app.base, 'X-Forwarded-For': '100.64.0.2', 'Tailscale-User-Login': user }, body: JSON.stringify({ password })
  });
  try {
    for (let i = 0; i < 6; i++) assert.equal((await attempt('attacker@example.com')).status, 401);
    assert.equal((await attempt('attacker@example.com')).status, 429);
    assert.equal((await attempt('owner@example.com', app.password)).status, 200, 'the owner is not locked out by someone else');
  } finally { await app.close(); }
});

test('refuses a short hand-set access password', async () => {
  const configHome = await mkdtemp(path.join(os.tmpdir(), 'jcode-mobile-test-'));
  try {
    await writeFile(path.join(configHome, 'password'), 'short-pass\n', { mode: 0o600 });
    await assert.rejects(createApp({ adapter: {}, configHome, port: 0 }), /at least 16 characters/);
  } finally { await rm(configHome, { recursive: true, force: true }); }
});

test('static files are compressed, revalidated with ETags, and vendor files are cacheable', async () => {
  const app = await fixture();
  try {
    const first = await fetch(app.base + '/js/main.js', { headers: { 'Accept-Encoding': 'br' } });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('content-encoding'), 'br');
    assert.equal(first.headers.get('cache-control'), 'no-cache');
    const etag = first.headers.get('etag');
    assert.match(etag, /^"[\w-]+"$/);
    assert.match(await first.text(), /import/);
    const again = await fetch(app.base + '/js/main.js', { headers: { 'If-None-Match': etag } });
    assert.equal(again.status, 304);
    const vendor = await fetch(app.base + '/vendor/mermaid/mermaid.esm.min.mjs');
    assert.equal(vendor.status, 200);
    assert.match(vendor.headers.get('content-type'), /javascript/);
    assert.match(vendor.headers.get('cache-control'), /max-age=/);
  } finally { await app.close(); }
});
