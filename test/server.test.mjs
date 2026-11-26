import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';

async function fixture() {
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
  const app = await createApp({ adapter, configHome, port: 0 });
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

    const nativeToken = 'android-token-1234567890';
    const native = await app.post('/api/push/register', { platform: 'android', token: nativeToken, preferences: { review: true, done: false } }, cookie);
    assert.equal(native.status, 200);
    assert.deepEqual((await native.json()).preferences, { review: true, done: false });
    const nativeStatus = await fetch(app.base + '/api/push/native-status', { headers: { Cookie: cookie } });
    assert.deepEqual(await nativeStatus.json(), { available: true, configured: { android: false, ios: false }, registered: 1 });
    const nativeUnregistered = await app.post('/api/push/unregister', { platform: 'android', token: nativeToken }, cookie);
    assert.equal(nativeUnregistered.status, 200);
    assert.deepEqual(await (await fetch(app.base + '/api/push/native-status', { headers: { Cookie: cookie } })).json(), { available: false, configured: { android: false, ios: false }, registered: 0 });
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
    assert.match(first, /retry: 2000/);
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
    assert.match(html, /toggle-password/);
    assert.match(html, /data-filter="all"/);
    assert.match(html, /data-filter="connected"/);
    assert.match(html, /data-filter="running"/);
    assert.match(html, /data-filter="approval"/);
    assert.match(html, /activity-banner/);
    assert.match(html, /activity-text/);
    assert.match(html, /usage-panel/);
    assert.match(html, /usage-trigger/);
    assert.match(html, /<dialog id="usage-panel"/);
    assert.match(html, /usage-model/);
    assert.match(html, /usage-limits/);
    assert.match(html, /model-controls/);
    assert.match(html, /model-trigger/);
    assert.match(html, /<dialog id="model-controls"/);
    assert.match(html, /model-filter/);
    assert.match(html, /model-account-note/);
    assert.match(html, /composer-controls/);
    assert.match(html, /model-select/);
    assert.match(html, /effort-select/);
    assert.match(html, /id="file-upload"/);
    assert.match(html, /attachment-list/);
    assert.match(html, /notification-settings/);
    assert.match(html, /class="icon-btn web-only" id="notification-settings"/);
    assert.match(html, /notification-dialog/);
    assert.match(html, /notification-toggle/);
    assert.match(html, /report-issue/);
    assert.match(html, /report-dialog/);
    assert.match(html, /endpoint-setup/);
    assert.match(html, /endpoint-form/);
    assert.match(html, /endpoint-forget/);
    assert.match(html, /endpoint-settings/);
    assert.match(html, /login-endpoint-settings/);
    const script = await (await fetch(app.base + '/app.js')).text();
    assert.match(script, /function renderMarkdown/);
    assert.match(script, /function splitTableRow/);
    assert.match(script, /function isTableSeparator/);
    assert.match(script, /markdown-table-wrap/);
    assert.match(script, /markdown-content/);
    assert.match(script, /function normalizeThoughtMarkup/);
    assert.match(script, /escapedBold/);
    assert.match(script, /JCode · Working note/);
    assert.match(script, /isToolRole/);
    assert.match(script, /previous\?\.classList\.contains\('assistant'\)/);
    assert.match(script, /loadUsage/);
    assert.match(script, /loadSettings/);
    assert.match(script, /changeSetting/);
    assert.match(script, /showModal/);
    assert.match(script, /usage-close/);
    assert.match(script, /model-close/);
    assert.match(script, /function renderModelOptions/);
    assert.match(script, /Detected accounts/);
    assert.match(script, /Observed since connection/);
    assert.match(script, /function transcriptNearBottom/);
    assert.match(script, /function sessionRecency/);
    assert.match(script, /function shortSessionId/);
    assert.match(script, /function relationLabel/);
    assert.match(script, /backgroundTasks/);
    assert.match(script, /backgroundDetail/);
    assert.match(script, /function working/);
    assert.match(script, /updated_at_ms/);
    assert.match(script, /last_active_at_ms/);
    assert.match(script, /history\.pushState/);
    assert.match(script, /window\.addEventListener\('popstate'/);
    assert.match(script, /function imageFigure/);
    assert.match(script, /function readAttachment/);
    assert.match(script, /attachments/);
    assert.match(script, /stream_unavailable/);
    assert.match(script, /registerPush/);
    assert.doesNotMatch(script, /capacitorPush|registerNativePushWithServer|pushNotificationActionPerformed|api\/push\/native-status/);
    assert.match(script, /jcode-mobile-endpoint/);
    assert.match(script, /localStorage\.removeItem\('jcode-mobile-endpoint'\)/);
    assert.match(script, /isNativePlatform/);
    assert.match(script, /const capacitorApp = window\.Capacitor\?\.Plugins\?\.App \|\| window\.Capacitor\?\.registerPlugin\?\.\('App'\)/);
    assert.match(script, /function nativeBack/);
    assert.match(script, /function sessionUrl/);
    assert.match(script, /backButton/);
    assert.match(script, /typeof capacitorApp\?\.addListener === 'function'/);
    assert.match(script, /addEventListener\('backbutton'/);
    assert.match(script, /Could not reach the saved workstation address/);
    assert.match(script, /withCredentials/);
    assert.match(script, /api\/push\/subscribe/);
    assert.match(script, /notification-settings/);
    assert.doesNotMatch(script, /innerHTML/);
    const style = await (await fetch(app.base + '/style.css')).text();
    assert.match(style, /\.markdown-code/);
    assert.match(style, /\.markdown-table-wrap/);
    assert.match(style, /\.markdown-table/);
    assert.match(style, /\.markdown-content/);
    assert.match(style, /\.usage-panel/);
    assert.match(style, /\.session-meta/);
    assert.match(style, /\.state-badge\.background/);
    assert.match(style, /\.message\.thought/);
    assert.match(style, /\.message\.tool/);
    assert.match(style, /border: 1px dashed/);
    assert.match(style, /\.activity-background/);
    assert.match(style, /\.model-controls/);
    assert.match(style, /\.model-search-field/);
    assert.match(style, /\.model-account-note/);
    assert.match(style, /\.composer-controls/);
    assert.match(style, /\.control-trigger/);
    assert.match(style, /dialog\.control-dialog/);
    assert.match(style, /overflow-anchor: none/);
    assert.match(style, /\.chat-figure/);
    assert.match(style, /\.attach-button/);
    assert.match(style, /\.side-actions/);
    assert.match(style, /\.notification-status/);
    assert.match(style, /\.link-button/);
    assert.match(style, /\.control-dialog form textarea/);
    const serviceWorker = await fetch(app.base + '/sw.js');
    assert.equal(serviceWorker.status, 200);
    assert.match(await serviceWorker.text(), /showNotification/);
    const file = await fetch(app.base + '/package.json'); assert.equal(file.status, 404);
    const badRoute = await fetch(app.base + '/src/server.mjs'); assert.equal(badRoute.status, 404);
  } finally { await app.close(); }
});
