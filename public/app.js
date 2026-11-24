'use strict';
const $ = (id) => document.getElementById(id);
const app = $('app'), login = $('login');
const endpointSetup = $('endpoint-setup');
const capacitorNative = Boolean(window.Capacitor?.isNativePlatform?.());
const capacitorApp = window.Capacitor?.Plugins?.App || window.Capacitor?.registerPlugin?.('App');
const capacitorPush = window.Capacitor?.Plugins?.PushNotifications || window.Capacitor?.registerPlugin?.('PushNotifications');
const nativeLocalOrigin = ['http:', 'https:'].includes(location.protocol) && location.hostname === 'localhost' && !location.port;
const nativeApp = capacitorNative || location.protocol === 'capacitor:' || nativeLocalOrigin;
if (nativeApp) document.documentElement.classList.add('native-app');
const state = { sessions: [], active: null, eventSource: null, live: null, liveText: '', attachments: [], knownPermissions: new Set(), toolCards: new Map(), filter: 'all', streamGeneration: 0, activity: 'done', settings: null, backgroundTasks: new Map(), backgroundReason: '' };
let toastTimer;
let pushRegistration;
let nativePushListenersReady = false;
let nativePushToken;
function nativePushStorageKey() { return `jcode-mobile-native-push:${nativePushPlatform()}`; }
function restoreNativePushToken() { if (nativeApp) nativePushToken = localStorage.getItem(nativePushStorageKey()) || undefined; }
function toast(message) { const t = $('toast'); t.textContent = message; t.classList.remove('hidden'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 4200); }
function normalizeEndpoint(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Use an HTTPS workstation address.');
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch (error) {
    if (error.message === 'Use an HTTPS workstation address.') throw error;
    throw new Error('Enter a valid HTTPS workstation address.');
  }
}
function storedEndpoint() { return localStorage.getItem('jcode-mobile-endpoint') || ''; }
function apiRoute(route) {
  if (!nativeApp) return route;
  const endpoint = storedEndpoint();
  if (!endpoint) throw new Error('Set the workstation address first.');
  return `${endpoint}${route}`;
}
function base64ToBytes(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const decoded = atob(normalized);
  return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
}
function pushStatus() {
  if (nativeApp) return nativePushToken ? 'Notifications are on.' : 'Notifications are off.';
  if (!('Notification' in window)) return 'Notifications are not supported in this browser.';
  if (Notification.permission === 'denied') return 'Notifications are blocked in this browser.';
  return pushRegistration?.pushManager ? 'Notifications are off.' : 'Notifications are not set up.';
}
function nativePushPlatform() {
  return window.Capacitor?.getPlatform?.() || (navigator.userAgent.includes('Android') ? 'android' : 'ios');
}
async function registerNativePushWithServer(token) {
  const result = await post('/api/push/register', { platform: nativePushPlatform(), token, preferences: { review: true, done: true } });
  nativePushToken = token;
  localStorage.setItem(nativePushStorageKey(), token);
  if (result?.providerConfigured === false) $('notification-status').textContent = 'Registered, but the workstation push provider is not configured yet.';
}
async function setupNativePushListeners() {
  if (!nativeApp || !capacitorPush || nativePushListenersReady || typeof capacitorPush.addListener !== 'function') return;
  nativePushListenersReady = true;
  await capacitorPush.addListener('registration', ({ value }) => {
    void registerNativePushWithServer(value).catch((error) => { $('notification-status').textContent = error.message; });
  });
  await capacitorPush.addListener('registrationError', (error) => {
    $('notification-status').textContent = error?.error || 'Notification registration failed.';
  });
  await capacitorPush.addListener('pushNotificationReceived', (notification) => {
    toast(notification?.title || notification?.body || 'New JCode notification');
  });
  await capacitorPush.addListener('pushNotificationActionPerformed', ({ notification }) => {
    const data = notification?.data || {};
    const target = data.url || (data.sessionId ? `/?session=${encodeURIComponent(data.sessionId)}` : '');
    if (target) location.href = target;
  });
}
async function toggleNativePushNotifications() {
  if (!capacitorPush) throw new Error('Native notifications are not available.');
  if (nativePushToken) {
    await post('/api/push/unregister', { platform: nativePushPlatform(), token: nativePushToken });
    await capacitorPush.unregister?.();
    nativePushToken = undefined;
    localStorage.removeItem(nativePushStorageKey());
    $('notification-status').textContent = 'Notifications are off.';
    return;
  }
  const providerStatus = await request('/api/push/native-status');
  const platform = nativePushPlatform();
  if (!providerStatus?.configured?.[platform]) {
    throw new Error(`Native ${platform} push is not configured on this workstation yet.`);
  }
  await setupNativePushListeners();
  const permission = await capacitorPush.requestPermissions();
  if (permission.receive !== 'granted') {
    $('notification-status').textContent = 'Notifications are off.';
    return;
  }
  await capacitorPush.register();
  $('notification-status').textContent = 'Waiting for notification registration…';
}
async function registerPush() {
  if (nativeApp) throw new Error('Browser push notifications are not configured in the native app.');
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) throw new Error('Web Push is not supported in this browser');
  pushRegistration ||= await navigator.serviceWorker.register('/sw.js');
  return pushRegistration;
}
async function togglePushNotifications() {
  const statusText = $('notification-status');
  const button = $('notification-toggle');
  button.disabled = true;
  try {
    if (nativeApp) {
      await toggleNativePushNotifications();
      button.textContent = nativePushToken ? 'Turn off notifications' : 'Enable notifications';
      return;
    }
    const registration = await registerPush();
    const existing = await registration.pushManager.getSubscription();
    if (existing) {
      await post('/api/push/unsubscribe', { endpoint: existing.endpoint });
      await existing.unsubscribe();
      statusText.textContent = 'Notifications are off.';
      button.textContent = 'Enable notifications';
      return;
    }
    const config = await request('/api/push/config');
    if (!config?.publicKey) throw new Error('Notifications are not available');
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') { statusText.textContent = 'Notifications are off.'; return; }
    const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64ToBytes(config.publicKey) });
    await post('/api/push/subscribe', subscription.toJSON());
    statusText.textContent = 'Notifications are on.';
    button.textContent = 'Turn off notifications';
  } catch (error) {
    statusText.textContent = error.message;
    toast(error.message);
  } finally { button.disabled = false; }
}
async function request(route, options = {}) {
  const response = await fetch(apiRoute(route), {
    credentials: nativeApp ? 'include' : 'same-origin', cache: 'no-store',
    ...options,
    ...(options.body ? { headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } } : {})
  });
  let data;
  try { data = await response.json(); } catch { throw new Error('Unexpected server response'); }
  if (!response.ok) {
    if (response.status === 401) { showLogin(); }
    const error = new Error(data.error || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return data;
}
async function post(route, value = {}) { return request(route, { method: 'POST', body: JSON.stringify(value) }); }
function label(s) { return s.title || s.agent_label || (s.working_dir || '').split('/').filter(Boolean).pop() || s.session_id.slice(0, 10); }
function shortSessionId(s) {
  const value = String(s?.session_id || '');
  const tail = value.split('_').filter(Boolean).pop() || value;
  return tail.slice(0, 8) || 'unknown';
}
function relationLabel(s, counts) {
  const count = s?.parent_session_id ? counts.get(s.parent_session_id) || 0 : 0;
  return count > 1 ? `Related task group · ${count} sessions` : 'Separate transcript';
}
function status(s) {
  const fields = ['live_status', 'status', 'state', 'activity', 'phase', 'turn_status', 'agent_status'];
  const values = fields.map((field) => s?.[field]).filter((value) => value !== undefined && value !== null).map((value) => String(value).trim().toLowerCase());
  const x = values.join(' ');
  const workingFlag = ['working', 'running', 'busy', 'active', 'is_working', 'is_running', 'generating', 'processing', 'streaming', 'turn_active']
    .some((field) => s?.[field] === true);
  if (/permission|approval|input.required|waiting.for.user/.test(x)) return 'approval';
  if (/background|waiting[._ -]+for[._ -]+background/.test(x)) return 'background';
  if (workingFlag || /\b(run|running|work|working|busy|stream|streaming|generat|execut|active|thinking|processing|responding|pending|queued|in[._ -]?progress|continuing)\b/.test(x)) return 'running';
  if (/\b(idle|done|completed|finished|ready|stopped|disconnected|closed)\b/.test(x)) return 'idle';
  return 'unknown';
}
function working(s) { return ['running', 'background'].includes(status(s)); }
function connected(s) { return s?.user_connected === true; }
function presenceSupported() { return state.sessions.some(s => Object.hasOwn(s, 'user_connected')); }
function sessionRecency(s) {
  return Math.max(Number(s?.updated_at_ms) || 0, Number(s?.last_active_at_ms) || 0);
}
function el(tag, cls, text) { const v = document.createElement(tag); if (cls) v.className = cls; if (text !== undefined) v.textContent = text; return v; }
function statusView(value) { return value === 'running' ? 'Working' : value === 'background' ? 'Background' : value === 'approval' ? 'Review' : value === 'idle' ? 'Done' : value === 'unknown' ? 'Unknown' : 'Done'; }
function activityView(value) { return value === 'thinking' ? 'Thinking' : value === 'working' ? 'Working' : value === 'background' ? 'Background' : value === 'tool' ? 'Tool' : value === 'review' ? 'Review' : value === 'reconnecting' ? 'Reconnecting' : 'Done'; }
function backgroundDetail() {
  const task = state.backgroundTasks.values().next().value;
  if (state.backgroundReason) return state.backgroundReason;
  if (!task) return 'JCode is waiting for a background task';
  return [task.label, task.summary, Number.isFinite(task.percent) ? `${task.percent}%` : 'in progress'].filter(Boolean).join(' · ');
}
function setActivity(value) {
  state.activity = value;
  updateSettingsAvailability();
  const view = activityView(value);
  const pill = $('session-status');
  if (pill) {
    pill.className = `status-pill activity-${value}`;
    pill.textContent = view;
    pill.setAttribute('aria-label', `Assistant status: ${view}`);
  }
  const banner = $('activity-banner');
  if (banner) {
    banner.className = `activity-banner activity-${value}${value === 'done' ? ' hidden' : ''}`;
    $('activity-text').textContent = view;
    $('activity-detail').textContent = value === 'thinking' ? 'JCode is thinking about your request' : value === 'working' ? 'JCode is writing a response' : value === 'background' ? backgroundDetail() : value === 'tool' ? 'JCode is using a tool' : value === 'review' ? (state.backgroundReason || 'JCode needs your review') : value === 'reconnecting' ? 'Reconnecting to JCode' : 'Waiting for a prompt';
  }
}
function formatCount(value) { return Number.isFinite(value) ? new Intl.NumberFormat().format(value) : 'Not available'; }
function formatTokens(usage) {
  if (!usage) return 'No events observed';
  const parts = [];
  if (Number.isFinite(usage.input)) parts.push(`${formatCount(usage.input)} in`);
  if (Number.isFinite(usage.output)) parts.push(`${formatCount(usage.output)} out`);
  if (Number.isFinite(usage.cache_read_input) && usage.cache_read_input > 0) parts.push(`${formatCount(usage.cache_read_input)} cached`);
  return parts.length ? parts.join(' · ') : 'No token values reported';
}
function clearUsage() {
  const panel = $('usage-panel');
  if (panel.open) panel.close();
  panel.classList.add('hidden');
  $('usage-trigger').classList.add('hidden');
  $('usage-summary').textContent = 'Choose a session';
  $('usage-model').textContent = 'Not available';
  $('usage-tokens').textContent = 'Not available';
  $('usage-routes').textContent = 'Not available';
  $('usage-turns').textContent = 'Not available';
  $('usage-limits').textContent = 'Not reported by bridge';
}
function renderUsage(runtime) {
  const panel = $('usage-panel');
  panel.classList.remove('hidden');
  $('usage-trigger').classList.remove('hidden');
  if (!runtime?.available) {
    $('usage-summary').textContent = 'Unavailable';
    $('usage-model').textContent = runtime?.reason || 'Not available';
    $('usage-tokens').textContent = 'Not available';
    $('usage-routes').textContent = 'Not available';
    $('usage-turns').textContent = 'Not available';
    $('usage-limits').textContent = 'Not reported by bridge';
    return;
  }
  const model = [runtime.provider, runtime.model].filter(Boolean).join(' · ') || 'Model not reported';
  const observed = runtime.token_usage;
  $('usage-summary').textContent = observed ? `Observed since connection · ${formatCount(observed.turns)} turns` : 'Runtime metadata available';
  $('usage-model').textContent = model;
  $('usage-tokens').textContent = formatTokens(observed);
  $('usage-routes').textContent = Number.isFinite(runtime.available_routes) && Number.isFinite(runtime.route_count)
    ? `${formatCount(runtime.available_routes)} available of ${formatCount(runtime.route_count)}` : 'Not available';
  $('usage-turns').textContent = Number.isFinite(runtime.tracked_turns)
    ? `${formatCount(runtime.tracked_turns)} tracked · ${formatCount(runtime.selected_turns)} selected`
    : 'Not available';
  $('usage-limits').textContent = runtime.limits
    ? JSON.stringify(runtime.limits)
    : (runtime.limits_note || 'Not reported by bridge');
}
async function loadUsage(id) {
  if (!id) return;
  try {
    const { runtime } = await request(`/api/sessions/${encodeURIComponent(id)}/runtime`);
    if (state.active === id) renderUsage(runtime);
  } catch (error) {
    if (state.active === id) renderUsage({ available: false, reason: error.status === 401 ? 'Sign in to view usage' : 'Usage unavailable' });
  }
}
function clearSettings() {
  state.settings = null;
  const panel = $('model-controls');
  if (panel.open) panel.close();
  panel.classList.add('hidden');
  $('model-trigger').classList.add('hidden');
  $('model-controls-summary').textContent = 'Choose a session';
  $('model-controls-note').textContent = 'Settings apply to the next turn.';
  $('model-controls-note').classList.remove('error');
  $('model-account-note').textContent = 'Provider accounts are not reported yet.';
  $('model-account-note').classList.remove('error');
  $('model-filter').value = '';
  $('model-filter').disabled = true;
  $('model-select').replaceChildren(el('option', '', 'Not available'));
  $('effort-select').replaceChildren(el('option', '', 'Not available'));
  updateSettingsAvailability();
}
function settingsBusy() { return ['thinking', 'working', 'tool', 'review', 'reconnecting'].includes(state.activity); }
function updateSettingsAvailability() {
  const settings = state.settings;
  if (!$('model-select')) return;
  $('model-filter').disabled = !settings?.available || settingsBusy();
  $('model-select').disabled = !settings?.supports_model || settingsBusy();
  $('effort-select').disabled = !settings?.supports_effort || settingsBusy();
}
function renderModelOptions() {
  const settings = state.settings;
  const modelSelect = $('model-select');
  if (!modelSelect) return;
  const query = $('model-filter').value.trim().toLowerCase();
  const accounts = Array.isArray(settings?.accounts) ? settings.accounts : [];
  const accountText = accounts.map((account) => [account.provider, account.label, account.email].filter(Boolean).join(' ')).join(' ').toLowerCase();
  const accountMatches = query && accountText.includes(query);
  const models = Array.isArray(settings?.models) ? settings.models : [];
  const visible = models.filter((model) => {
    if (!query || accountMatches) return true;
    return [model.id, model.provider, model.account, model.email].filter(Boolean).join(' ').toLowerCase().includes(query);
  });
  modelSelect.replaceChildren();
  for (const model of visible) {
    const option = document.createElement('option');
    option.value = model.id;
    option.textContent = model.provider ? `${model.provider} · ${model.id}` : model.id;
    option.disabled = model.available === false;
    modelSelect.append(option);
  }
  if (!visible.length) modelSelect.append(el('option', '', query ? 'No matching models' : 'No models reported'));
  if (settings?.current_model && !visible.some((model) => model.id === settings.current_model)) {
    const current = models.find((model) => model.id === settings.current_model);
    const currentText = current ? [current.id, current.provider, current.account, current.email].filter(Boolean).join(' ').toLowerCase() : '';
    if (!query || accountMatches || currentText.includes(query)) {
      const option = document.createElement('option');
      option.value = settings.current_model;
      option.textContent = settings.current_provider ? `${settings.current_provider} · ${settings.current_model}` : settings.current_model;
      modelSelect.append(option);
    }
  }
  modelSelect.value = settings?.current_model || '';
}
function renderSettings(settings) {
  state.settings = settings || null;
  const panel = $('model-controls');
  panel.classList.remove('hidden');
  $('model-trigger').classList.remove('hidden');
  const modelSelect = $('model-select');
  const effortSelect = $('effort-select');
  effortSelect.replaceChildren();
  if (!settings?.available) {
    $('model-controls-summary').textContent = 'Unavailable';
    $('model-controls-note').textContent = settings?.reason || 'Model and effort controls are unavailable.';
    $('model-controls-note').classList.add('error');
    $('model-account-note').textContent = 'Provider accounts are unavailable from this bridge.';
    $('model-account-note').classList.add('error');
    modelSelect.append(el('option', '', 'Not available'));
    effortSelect.append(el('option', '', 'Not available'));
    updateSettingsAvailability();
    return;
  }
  renderModelOptions();
  const choose = el('option', '', 'Choose effort'); choose.value = ''; effortSelect.append(choose);
  for (const effort of (Array.isArray(settings.effort_options) ? settings.effort_options : [])) {
    const option = document.createElement('option'); option.value = effort; option.textContent = effort[0].toUpperCase() + effort.slice(1); effortSelect.append(option);
  }
  effortSelect.value = settings.current_effort || '';
  const modelLabel = [settings.current_provider, settings.current_model].filter(Boolean).join(' · ') || 'Model not reported';
  $('model-controls-summary').textContent = modelLabel;
  $('model-controls-note').textContent = settings.current_provider ? `${settings.current_provider} · Changes apply when JCode is idle.` : 'Changes apply when JCode is idle.';
  $('model-controls-note').classList.remove('error');
  const accounts = Array.isArray(settings.accounts) ? settings.accounts.filter((account) => account?.label) : [];
  const accountLabels = accounts.map((account) => account.provider ? `${account.provider} · ${account.label}` : account.label);
  const accountDetails = accounts.map((account) => account.email ? `${account.label} (${account.email})` : account.label);
  const currentAccount = settings.current_account ? `Active account: ${settings.current_account}${settings.current_account_email ? ` (${settings.current_account_email})` : ''}. ` : '';
  $('model-account-note').textContent = accountLabels.length
    ? `${currentAccount}Detected accounts: ${accountDetails.join(', ')}. Account routing is controlled by the JCode bridge.`
    : `${currentAccount}The bridge has not reported provider account labels.`;
  $('model-account-note').classList.remove('error');
  updateSettingsAvailability();
}
async function loadSettings(id) {
  if (!id) return;
  try {
    const { settings } = await request(`/api/sessions/${encodeURIComponent(id)}/settings`);
    if (state.active === id) renderSettings(settings);
  } catch (error) {
    if (state.active === id) renderSettings({ available: false, reason: error.status === 401 ? 'Sign in to change model settings' : 'Model settings unavailable' });
  }
}
async function changeSetting(field, value) {
  if (!state.active || !value) return;
  const id = state.active;
  try {
    await post(`/api/sessions/${encodeURIComponent(id)}/settings`, { [field]: value });
    if (state.active !== id) return;
    await loadSettings(id);
    toast(field === 'model' ? 'Model updated for the next turn' : 'Reasoning effort updated for the next turn');
  } catch (error) {
    if (state.active === id) await loadSettings(id);
    toast(error.message);
  }
}
function transcriptNearBottom() {
  const transcript = $('transcript');
  return transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 120;
}
function scrollTranscript() { const transcript = $('transcript'); transcript.scrollTop = transcript.scrollHeight; }
function connection(good, text) { $('connection-text').textContent = text; $('connection-dot').className = 'dot ' + (good ? 'dot-good' : 'dot-bad'); }
function showEndpointSetup(message = '') {
  endpointSetup?.classList.remove('hidden');
  login.classList.add('hidden');
  app.classList.add('hidden');
  const endpoint = storedEndpoint();
  if ($('endpoint')) $('endpoint').value = endpoint;
  if ($('endpoint-error')) $('endpoint-error').textContent = message;
  $('endpoint-forget')?.classList.toggle('hidden', !endpoint);
  $('endpoint')?.focus();
}
function showLogin() { endpointSetup?.classList.add('hidden'); login.classList.remove('hidden'); app.classList.add('hidden'); }
function showApp() { endpointSetup?.classList.add('hidden'); login.classList.add('hidden'); app.classList.remove('hidden'); }
function renderSessions() {
  const q = $('search').value.toLowerCase();
  const list = $('session-list'); list.replaceChildren();
  const mode = state.filter;
  const sessions = state.sessions
    .filter(s => (mode === 'all' || (mode === 'connected' && connected(s)) || (mode === 'running' ? working(s) : status(s) === mode)) && `${label(s)} ${s.working_dir || ''} ${s.session_id}`.toLowerCase().includes(q))
    .map((s, index) => ({ s, index }))
    .sort((a, b) => sessionRecency(b.s) - sessionRecency(a.s)
      || Number(status(b.s) === 'running' || status(b.s) === 'background') - Number(status(a.s) === 'running' || status(a.s) === 'background')
      || Number(status(b.s) === 'approval') - Number(status(a.s) === 'approval')
      || Number(connected(b.s)) - Number(connected(a.s))
      || a.index - b.index)
    .map(x => x.s);
  $('stat-total').textContent = String(state.sessions.length);
  $('stat-connected').textContent = presenceSupported() ? String(state.sessions.filter(connected).length) : '—';
  const workingCount = state.sessions.filter(s => status(s) === 'running').length;
  const backgroundCount = state.sessions.filter(s => status(s) === 'background').length;
  $('stat-running').textContent = String(workingCount);
  $('stat-other').textContent = String(state.sessions.filter(s => status(s) === 'approval').length);
  $('filter-summary').textContent = ({ all: 'All saved sessions', connected: 'Sessions with a user attached', running: `Working: ${workingCount} · Background: ${backgroundCount}`, approval: 'Sessions needing review' })[mode];
  document.querySelectorAll('.filter-btn').forEach(button => {
    const active = button.dataset.filter === mode;
    button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active));
  });
  $('presence-note').textContent = presenceSupported()
    ? 'Saved sessions stay visible in All. Each row is a separate transcript. Related task groups share a parent when the bridge reports one. Connected means a user client is attached.'
    : 'Your JCode bridge does not report user connection presence.';
  const relatedCounts = new Map();
  for (const session of state.sessions) {
    if (session.parent_session_id) relatedCounts.set(session.parent_session_id, (relatedCounts.get(session.parent_session_id) || 0) + 1);
  }
  if (!sessions.length) {
    list.append(el('p','placeholder',mode === 'connected' ? 'No connected sessions reported. Try All, or check whether your JCode build reports user_connected.' : mode === 'running' ? 'No foreground work is active. Background sessions are shown as Background.' : mode === 'approval' ? 'No sessions need review right now.' : 'No matching sessions.'));
    return;
  }
  for (const s of sessions) {
    const button = el('button', 'session-card' + (s.session_id === state.active ? ' selected' : ''));
    button.type = 'button'; button.title = s.session_id;
    button.setAttribute('aria-label', `Open ${label(s)}`);
    button.append(el('div', 'avatar', label(s).trim().slice(0, 2).toUpperCase()));
    const details = el('div', 'session-details');
    details.append(el('strong', '', label(s)), el('small', '', s.working_dir || 'Saved JCode session'), el('small', 'session-meta', `${relationLabel(s, relatedCounts)} · ID ${shortSessionId(s)}`));
    if (s.activity_detail) details.append(el('small', 'session-activity-detail', s.activity_detail));
    button.append(details);
    const right = el('div', 'session-time');
    if (connected(s)) right.append(el('span','connected-label','● Connected'));
    const stateName = status(s);
    const badge = el('span', 'state-badge ' + stateName, statusView(stateName));
    right.append(badge); button.append(right);
    button.addEventListener('click', () => openSession(s.session_id)); list.append(button);
  }
}
async function refreshSessions(quiet = false) {
  try {
    const data = await request('/api/sessions');
    state.sessions = data.sessions;
    renderSessions(); connection(true, 'Connected to JCode');
    if (state.active) renderTitle();
  } catch (error) { connection(false, 'Bridge unavailable'); if (!quiet) toast(error.message); }
}
function renderTitle() {
  const s = state.sessions.find(x => x.session_id === state.active);
  $('session-title').textContent = s ? label(s) : 'Unknown session';
  $('session-path').textContent = s?.working_dir || state.active || 'No project directory';
  const st = status(s); $('session-status').className = 'status-pill ' + (st === 'idle' ? '' : st);
  $('session-status').textContent = (connected(s) ? 'Connected · ' : '') + statusView(st);
  if (state.activity && state.activity !== 'done') setActivity(state.activity);
}
function appendInline(parent, text) {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\([^\)\n]+\)|\*[^*\n]+\*|_[^_\n]+_)/g;
  let cursor = 0;
  for (const match of text.matchAll(pattern)) {
    const token = match[0];
    const start = match.index ?? 0;
    if (start > cursor) parent.append(document.createTextNode(text.slice(cursor, start)));
    if (token.startsWith('`')) {
      parent.append(el('code', 'inline-code', token.slice(1, -1)));
    } else if (token.startsWith('**') || token.startsWith('__')) {
      const strong = el('strong'); appendInline(strong, token.slice(2, -2)); parent.append(strong);
    } else if (token.startsWith('~~')) {
      const del = el('del'); appendInline(del, token.slice(2, -2)); parent.append(del);
    } else if (token.startsWith('[')) {
      const parts = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      const href = parts?.[2]?.trim() || '';
      if (parts && /^(https?:|mailto:)/i.test(href)) {
        const link = el('a', '', parts[1]); link.href = href; link.target = '_blank'; link.rel = 'noreferrer'; parent.append(link);
      } else {
        parent.append(document.createTextNode(token));
      }
    } else {
      const emphasis = el('em'); appendInline(emphasis, token.slice(1, -1)); parent.append(emphasis);
    }
    cursor = start + token.length;
  }
  if (cursor < text.length) parent.append(document.createTextNode(text.slice(cursor)));
}
function splitTableRow(line) {
  let value = String(line).trim();
  if (value.startsWith('|')) value = value.slice(1);
  if (value.endsWith('|') && !value.endsWith('\\|')) value = value.slice(0, -1);
  return value.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, '|').trim());
}
function isTableSeparator(line) {
  return /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}
function renderMarkdown(target, markdown) {
  target.replaceChildren();
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  let paragraph = [];
  const flushParagraph = () => {
    if (!paragraph.length) return;
    const block = el('p');
    paragraph.forEach((line, index) => { if (index) block.append(document.createElement('br')); appendInline(block, line); });
    target.append(block); paragraph = [];
  };
  for (let index = 0; index < lines.length; index++) {
    let line = lines[index];
    const fence = line.match(/^\s*```\s*([^\s`]*)\s*$/);
    if (fence) {
      flushParagraph();
      const code = [];
      index++;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index])) code.push(lines[index++]);
      const pre = el('pre', 'markdown-code'); pre.append(el('code', '', code.join('\n'))); target.append(pre);
      continue;
    }
    if (lines[index + 1] && line.includes('|') && isTableSeparator(lines[index + 1])) {
      flushParagraph();
      const tableWrap = el('div', 'markdown-table-wrap');
      const table = el('table', 'markdown-table');
      const head = el('thead');
      const headRow = el('tr');
      for (const cell of splitTableRow(line)) { const th = el('th'); appendInline(th, cell); headRow.append(th); }
      head.append(headRow); table.append(head);
      const body = el('tbody');
      index += 2;
      while (index < lines.length && lines[index].includes('|') && lines[index].trim()) {
        const row = el('tr');
        const cells = splitTableRow(lines[index]);
        for (let cellIndex = 0; cellIndex < headRow.children.length; cellIndex++) {
          const td = el('td'); appendInline(td, cells[cellIndex] || ''); row.append(td);
        }
        body.append(row); index++;
      }
      table.append(body); tableWrap.append(table); target.append(tableWrap); index--; continue;
    }
    const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) { flushParagraph(); const block = el(`h${heading[1].length}`); appendInline(block, heading[2]); target.append(block); continue; }
    const unordered = line.match(/^\s*[-*+]\s+(.+)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      flushParagraph();
      const list = el(ordered ? 'ol' : 'ul');
      do {
        const item = el('li'); appendInline(item, (ordered ? line.match(/^\s*\d+[.)]\s+(.+)$/) : line.match(/^\s*[-*+]\s+(.+)$/))[1]); list.append(item);
        index++;
        line = lines[index];
      } while (line && (ordered ? /^\s*\d+[.)]\s+/.test(line) : /^\s*[-*+]\s+/.test(line)));
      index--; target.append(list); continue;
    }
    const quote = line.match(/^\s*>\s?(.*)$/);
    if (quote) { flushParagraph(); const block = el('blockquote'); appendInline(block, quote[1]); target.append(block); continue; }
    if (!line.trim()) flushParagraph();
    else paragraph.push(line);
  }
  flushParagraph();
}
function isAssistantRole(role) {
  return /^(assistant|assistant_message|model|jcode)$/i.test(String(role || ''));
}
function isToolRole(role) {
  return /^(tool|tool_result|tool_output)$/i.test(String(role || ''));
}
function normalizeThoughtMarkup(content, role = '') {
  const raw = String(content ?? '');
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  let thoughtLines = 0;
  let contentLines = 0;
  const cleaned = lines.map((line) => {
    const trimmed = line.trim();
    const escapedBold = trimmed.match(/^\*[\u2060-\u206f]*\\\*\\\*(.*?)\\\*\\\*[\u2060-\u206f]*\*$/);
    if (escapedBold) {
      thoughtLines++;
      return escapedBold[1].trim();
    }
    const startsThought = trimmed.startsWith('\\');
    const endsThought = trimmed.endsWith('\\');
    if (!startsThought || !endsThought) {
      if (trimmed) contentLines++;
      return line;
    }
    const cleanedLine = trimmed.replace(/^\\+/, '').replace(/\\+$/, '').replace(/\\+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleanedLine) return line;
    thoughtLines++;
    return cleanedLine;
  });
  const thoughtRole = /^(thought|thinking|reasoning|analysis|jcode_thought|assistant_thought)$/i.test(String(role || ''));
  return { content: cleaned.join('\n'), thought: thoughtRole || (thoughtLines > 0 && contentLines === 0) };
}
function setBubbleContent(body, role, content) {
  if (isAssistantRole(role)) renderMarkdown(body, normalizeThoughtMarkup(content, role).content);
  else body.textContent = content;
}
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
function imageFigure(image) {
  const type = String(image?.media_type || '').toLowerCase();
  if (!imageTypes.has(type) || typeof image.data !== 'string' || !image.data) return null;
  const figure = el('figure', 'chat-figure');
  const imageElement = document.createElement('img');
  imageElement.src = `data:${type};base64,${image.data}`;
  imageElement.alt = image.label || 'Attached figure';
  imageElement.loading = 'lazy';
  imageElement.decoding = 'async';
  figure.append(imageElement);
  if (image.label) figure.append(el('figcaption', '', image.label));
  return figure;
}
function appendFigures(target, images) {
  for (const image of images || []) {
    const figure = imageFigure(image);
    if (figure) target.append(figure);
  }
}
function bubble(role, content, live = false, scrollMode = 'near') {
  const normalizedRole = String(role || '').toLowerCase();
  const isAssistant = isAssistantRole(role);
  const isTool = isToolRole(role);
  const thought = normalizeThoughtMarkup(content, role);
  content = thought.content;
  const shouldScroll = scrollMode === 'force' || (scrollMode === 'near' && transcriptNearBottom());
  const previous = $('transcript').lastElementChild;
  if (!live && isAssistant && previous?.classList.contains('assistant') && previous.classList.contains('thought') === thought.thought && !previous.querySelector('.live-tag')) {
    const body = previous.querySelector('.bubble');
    const combined = previous.dataset.content ? `${previous.dataset.content}\n\n${content}` : content;
    previous.dataset.content = combined;
    setBubbleContent(body, role, combined);
    if (shouldScroll) scrollTranscript();
    return previous;
  }
  const item = el('article', 'message ' + (normalizedRole === 'user' ? 'user' : isTool ? 'tool' : `assistant${thought.thought ? ' thought' : ''}`));
  if (isTool) {
    const details = el('details', 'tool-message'); details.append(el('summary', '', 'Tool output'));
    details.append(el('div', 'bubble', content)); item.append(details);
  } else {
    item.append(el('span', 'who', normalizedRole === 'user' ? 'You' : thought.thought ? 'JCode · Working note' : 'JCode'));
    const body = el('div', isAssistant ? 'bubble markdown-content' : 'bubble');
    setBubbleContent(body, role, content); item.append(body);
    item.dataset.content = content;
    if (live) item.append(el('span', 'live-tag', '● Streaming'));
  }
  $('transcript').append(item);
  if (shouldScroll) scrollTranscript();
  return item;
}
async function loadHistory() {
  if (!state.active) return;
  const id = state.active;
  const previousTop = $('transcript').scrollTop;
  const shouldScroll = transcriptNearBottom();
  try {
    const { messages, images = [] } = await request(`/api/sessions/${encodeURIComponent(id)}/history`);
    if (state.active !== id) return;
    const transcript = $('transcript'); transcript.replaceChildren(); state.live = null; state.liveText = ''; state.toolCards.clear();
    if (!messages.length) {
      const empty = el('div', 'empty-state');
      empty.append(el('div', 'empty-icon', '✦'), el('h2', '', 'Start a new conversation'), el('p', '', 'Ask JCode to inspect, explain, or change something in this project.'), el('span', 'empty-tip', 'Enter to send · Shift+Enter for a new line'));
      transcript.append(empty);
    }
    const anchored = new Map();
    for (const image of images) {
      if (Number.isInteger(image.history_message_index)) {
        const list = anchored.get(image.history_message_index) || [];
        list.push(image); anchored.set(image.history_message_index, list);
      }
    }
    messages.forEach((m, index) => {
      const item = bubble(m.role, m.content || '', false, 'none');
      appendFigures(item, anchored.get(index));
    });
    appendFigures(transcript, images.filter((image) => !Number.isInteger(image.history_message_index)));
    if (shouldScroll) scrollTranscript();
    else $('transcript').scrollTop = Math.min(previousTop, Math.max(0, $('transcript').scrollHeight - $('transcript').clientHeight));
    if (state.activity === 'thinking') setActivity('done');
  } catch (error) { if (state.active === id) toast(error.message); }
}
function clearApprovals() { $('approvals').replaceChildren(); state.knownPermissions.clear(); }
function addApproval(event, id) {
  if (!event.request_id || state.knownPermissions.has(event.request_id)) return;
  state.knownPermissions.add(event.request_id);
  const box = el('div','approval-card'); box.append(el('strong','', `Tool approval · ${event.tool_name || 'JCode'}`));
  box.append(el('p','', event.description || 'JCode is asking to run a tool. Review this request on your workstation if the description is incomplete.'));
  const actions = el('div','actions');
  const deny = el('button','secondary','Deny'), allow = el('button','primary','Allow once');
  for (const [button, decision] of [[deny, 'deny'], [allow, 'allow']]) {
    button.type = 'button'; button.addEventListener('click', async () => {
      allow.disabled = deny.disabled = true;
      try { await post(`/api/sessions/${encodeURIComponent(id)}/decision`, { request_id: event.request_id, decision }); box.remove(); state.knownPermissions.delete(event.request_id); toast(`Permission ${decision === 'allow' ? 'approved' : 'denied'}`); }
      catch (error) { allow.disabled = deny.disabled = false; toast(error.message); }
    });
  }
  actions.append(deny, allow); box.append(actions); $('approvals').append(box);
}
function updateLiveText(text) {
  setActivity('working');
  const shouldScroll = transcriptNearBottom();
  if (!state.live) { state.liveText = ''; state.live = bubble('assistant', '', true, shouldScroll ? 'force' : 'none'); }
  state.liveText += text;
  state.live.dataset.content = state.liveText;
  setBubbleContent(state.live.querySelector('.bubble'), 'assistant', state.liveText);
  if (shouldScroll) scrollTranscript();
}
function updateTool(event, id) {
  setActivity('tool');
  const shouldScroll = transcriptNearBottom();
  const key = event.call_id || `${id}:${event.tool_name || event.name || 'tool'}`;
  let card = state.toolCards.get(key);
  if (!card) {
    const details = el('details', 'tool-live');
    const summary = el('summary', '', `Tool: ${event.tool_name || event.name || 'JCode'}`);
    const body = el('div', 'bubble', 'Waiting for tool output…');
    details.append(summary, body);
    $('transcript').append(details);
    card = { details, body };
    state.toolCards.set(key, card);
  }
  const parts = [];
  for (const field of ['output', 'error', 'description', 'message']) {
    if (typeof event[field] === 'string' && event[field]) parts.push(event[field]);
  }
  if (parts.length) card.body.textContent = parts.join('\n');
  if (event.ev === 'tool_done' || event.status === 'completed' || event.status === 'failed') {
    card.details.open = false;
    card.details.querySelector('summary').textContent = `Tool: ${event.tool_name || event.name || 'JCode'}${event.status === 'failed' ? ' · Failed' : ' · Done'}`;
    setActivity(event.status === 'failed' ? 'review' : 'working');
  }
  if (shouldScroll) scrollTranscript();
}
function connectStream(id) {
  state.eventSource?.close();
  const generation = ++state.streamGeneration;
  const source = new EventSource(apiRoute(`/api/sessions/${encodeURIComponent(id)}/stream`), nativeApp ? { withCredentials: true } : undefined);
  state.eventSource = source;
  const current = () => state.active === id && state.eventSource === source && state.streamGeneration === generation;
  source.addEventListener('message', (message) => {
    if (!current()) return;
    let event; try { event = JSON.parse(message.data); } catch { return; }
    if (['reasoning_delta', 'message_accepted'].includes(event.ev)) {
      setActivity(event.ev === 'reasoning_delta' ? 'thinking' : 'working');
    }
    else if (event.ev === 'background_progress') {
      if (typeof event.task_id === 'string' && event.task_id) {
        if (event.done === true) state.backgroundTasks.delete(event.task_id);
        else state.backgroundTasks.set(event.task_id, { label: event.label, summary: event.summary, percent: event.percent });
      }
      state.backgroundReason = event.done === true ? '' : ['Waiting for', event.label, event.summary, Number.isFinite(event.percent) ? `${event.percent}%` : 'in progress'].filter(Boolean).join(': ');
      const wasBackground = state.activity === 'background';
      setActivity(state.backgroundTasks.size ? 'background' : (wasBackground ? 'done' : state.activity));
      refreshSessions(true);
    }
    else if (event.ev === 'tool_input_delta') { setActivity('tool'); updateTool(event, id); }
    else if (event.ev === 'text_delta' && typeof event.text === 'string') updateLiveText(event.text);
    else if (event.ev === 'permission_request') { state.backgroundReason = event.description ? `Waiting for permission: ${event.description}` : 'Waiting for permission'; setActivity('review'); addApproval(event, id); }
    else if (event.ev === 'background_tool_result') { state.backgroundReason = 'Waiting for background tool result'; setActivity('background'); }
    else if (event.ev === 'wake_requested') { state.backgroundReason = event.reason ? `Waking up: ${event.reason}` : 'Waking up'; setActivity('background'); }
    else if (event.ev === 'model_info' || event.ev === 'models') loadSettings(id);
    else if (event.ev === 'turn_done') { setActivity(state.backgroundTasks.size ? 'background' : 'done'); state.live = null; loadHistory(); loadUsage(id); loadSettings(id); refreshSessions(true); }
    else if (['tool_start', 'tool_exec', 'tool_done'].includes(event.ev)) updateTool(event, id);
    else if (event.ev === 'stream_unavailable') { setActivity('done'); connection(true, 'Connected to JCode'); toast('The workstation is actively using this session. Mobile will refresh its transcript automatically.'); }
    else if (event.ev === 'stream_error') { setActivity('reconnecting'); toast(event.message || 'Session stream disconnected'); }
    else if (event.ev === 'session_status') {
      const next = status({ live_status: event.status });
      if (next === 'approval') state.backgroundReason = 'Waiting for permission';
      else if (next === 'background') state.backgroundReason = 'Waiting for background work';
      const background = state.backgroundTasks.size > 0 && (next === 'idle' || next === 'unknown');
      setActivity(background || next === 'background' ? 'background' : next === 'approval' ? 'review' : next === 'running' ? 'working' : 'done');
      refreshSessions(true);
    }
  });
  source.addEventListener('error', () => { if (current()) { setActivity('reconnecting'); connection(false, 'Reconnecting…'); } });
  source.addEventListener('open', () => { if (current()) { if (state.activity === 'reconnecting') setActivity('done'); connection(true, 'Connected to JCode'); } });
}
function sessionUrl(id = '') {
  const url = new URL(location.href);
  if (id) url.searchParams.set('session', id);
  else url.searchParams.delete('session');
  return `${url.pathname}${url.search}${url.hash}`;
}
function openSessionHistory(next, replace = false) {
  if (replace) history.replaceState(next, '', sessionUrl(next.sessionId || ''));
  else history.pushState(next, '', sessionUrl(next.sessionId || ''));
}
async function openSession(id, { updateHistory = true } = {}) {
  if (updateHistory) {
    const next = { jcodeMobile: 'chat', sessionId: id };
    if (history.state?.jcodeMobile === 'chat') openSessionHistory(next, true);
    else openSessionHistory(next);
  }
  state.active = id;
  const selected = state.sessions.find((session) => session.session_id === id);
  state.backgroundReason = selected?.activity_detail || '';
  state.backgroundTasks.clear();
  setActivity(status(selected) === 'background' ? 'background' : status(selected) === 'approval' ? 'review' : 'thinking');
  state.live = null;
  state.toolCards.clear();
  clearApprovals();
  clearAttachments();
  clearUsage();
  clearSettings();
  app.classList.add('in-chat');
  $('composer').classList.remove('disabled-composer');
  for (const name of ['prompt','send','stop','rename','file-upload']) $(name).disabled = false;
  const loading = el('div', 'empty-state loading-state'); loading.append(el('div', 'loading-orb'), el('h2', '', 'Loading conversation…'), el('p', '', 'Reconnecting to this session')); $('transcript').replaceChildren(loading);
  renderTitle(); renderSessions(); connectStream(id); await Promise.all([loadHistory(), loadUsage(id), loadSettings(id)]);
  sessionStorage.setItem('jcode-mobile-session', id);
}
function showSessionList() {
  app.classList.remove('in-chat');
  if (state.eventSource) { state.eventSource.close(); state.eventSource = null; }
  state.streamGeneration++;
  state.active = null;
  state.backgroundReason = '';
  state.backgroundTasks.clear();
  clearAttachments();
  $('file-upload').disabled = true;
  clearUsage();
  clearSettings();
  renderSessions();
}
function back() {
  if (history.state?.jcodeMobile === 'chat') history.back();
  else {
    const next = { jcodeMobile: 'list' };
    openSessionHistory(next, true);
    showSessionList();
  }
}
function nativeBack(event = {}) {
  const openDialog = [...document.querySelectorAll('dialog[open]')].at(-1);
  if (openDialog) { openDialog.close(); return; }
  if (history.state?.jcodeMobile === 'chat' || state.active || app.classList.contains('in-chat')) {
    if (event.canGoBack === false && history.state?.jcodeMobile !== 'chat') { capacitorApp?.exitApp?.(); return; }
    back();
    return;
  }
  capacitorApp?.exitApp?.();
}
async function submit() {
  if (!state.active) return;
  const message = $('prompt').value.trim();
  if (!message && !state.attachments.length) return;
  const id = state.active;
  let attachments;
  try { attachments = await Promise.all(state.attachments.map(readAttachment)); }
  catch (error) { toast(error.message); return; }
  const imageAttachments = attachments.filter((attachment) => imageTypes.has(attachment.type));
  const display = [message, ...attachments.map((attachment) => `Attached: ${attachment.name}`)].filter(Boolean).join('\n');
  $('prompt').value = ''; resizePrompt();
  const item = bubble('user', display, false, 'force');
  appendFigures(item, imageAttachments.map((attachment) => ({ media_type: attachment.type, data: attachment.data, label: attachment.name })));
  setActivity('thinking'); $('send').disabled = true;
  try {
    await post(`/api/sessions/${encodeURIComponent(id)}/send`, { prompt: message, attachments });
    state.attachments = [];
    renderAttachments();
  }
  catch (error) {
    toast(error.status >= 500 ? 'Send result unknown. Check the session before trying again.' : error.message);
    if (state.active === id) $('prompt').value = message;
  }
  finally { $('send').disabled = false; }
}
function clearAttachments() { state.attachments = []; renderAttachments(); }
function renderAttachments() {
  const list = $('attachment-list');
  list.replaceChildren();
  state.attachments.forEach((file, index) => {
    const chip = el('div', 'attachment-chip');
    chip.append(el('span', '', file.name));
    const remove = el('button', '', '×');
    remove.type = 'button'; remove.title = `Remove ${file.name}`; remove.setAttribute('aria-label', `Remove ${file.name}`);
    remove.addEventListener('click', () => { state.attachments.splice(index, 1); renderAttachments(); });
    chip.append(remove); list.append(chip);
  });
}
function readAttachment(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const value = String(reader.result || '');
      const comma = value.indexOf(',');
      if (comma < 0) reject(new Error(`Could not read ${file.name}`));
      else resolve({ name: file.name, type: file.type || 'application/octet-stream', data: value.slice(comma + 1) });
    };
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}
function selectAttachments(event) {
  const files = [...event.target.files];
  const next = [...state.attachments];
  for (const file of files) {
    if (file.size > 8 * 1024 * 1024) { toast(`${file.name} is larger than 8 MiB`); continue; }
    if (next.length >= 5) { toast('Attach up to 5 files at a time'); break; }
    if (next.some((existing) => existing.name === file.name && existing.size === file.size && existing.lastModified === file.lastModified)) continue;
    if (next.reduce((total, existing) => total + existing.size, 0) + file.size > 16 * 1024 * 1024) { toast('Attachments are limited to 16 MiB per message'); break; }
    next.push(file);
  }
  state.attachments = next; event.target.value = ''; renderAttachments();
}
function resizePrompt() { const textarea = $('prompt'); textarea.style.height = 'auto'; textarea.style.height = Math.min(textarea.scrollHeight, 180) + 'px'; }
$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault(); $('login-error').textContent = '';
  try { await post('/api/login', { password: $('password').value }); $('password').value = ''; showApp(); await refreshSessions(); }
  catch (error) {
    if (nativeApp && error instanceof TypeError) {
      showEndpointSetup('Could not reach the saved workstation address. Check your private network, then verify the address.');
    } else $('login-error').textContent = error.message;
  }
});
$('endpoint-form')?.addEventListener('submit', (event) => {
  event.preventDefault();
  try {
    localStorage.setItem('jcode-mobile-endpoint', normalizeEndpoint($('endpoint').value));
    $('endpoint-error').textContent = '';
    location.reload();
  } catch (error) { $('endpoint-error').textContent = error.message; }
});
$('endpoint-forget')?.addEventListener('click', () => {
  localStorage.removeItem('jcode-mobile-endpoint');
  $('endpoint').value = '';
  $('endpoint-forget').classList.add('hidden');
  $('endpoint').focus();
});
$('endpoint-settings')?.addEventListener('click', () => showEndpointSetup());
$('login-endpoint-settings')?.addEventListener('click', () => showEndpointSetup());
$('toggle-password').addEventListener('click', () => {
  const input = $('password');
  const visible = input.type === 'text';
  input.type = visible ? 'password' : 'text';
  $('toggle-password').textContent = visible ? 'Show' : 'Hide';
  $('toggle-password').setAttribute('aria-pressed', String(!visible));
});
$('composer').addEventListener('submit', (event) => { event.preventDefault(); submit(); });
$('file-upload').addEventListener('change', selectAttachments);
function openControlDialog(id) {
  const dialog = $(id);
  if (!dialog.open) dialog.showModal();
}
$('usage-trigger').addEventListener('click', () => openControlDialog('usage-panel'));
$('model-trigger').addEventListener('click', () => openControlDialog('model-controls'));
$('usage-close').addEventListener('click', () => $('usage-panel').close());
$('model-close').addEventListener('click', () => $('model-controls').close());
for (const dialog of [$('usage-panel'), $('model-controls')]) {
  dialog.addEventListener('click', (event) => { if (event.target === dialog) dialog.close(); });
}
$('model-filter').addEventListener('input', renderModelOptions);
$('model-select').addEventListener('change', (event) => changeSetting('model', event.target.value));
$('effort-select').addEventListener('change', (event) => changeSetting('effort', event.target.value));
$('prompt').addEventListener('input', resizePrompt);
$('prompt').addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); submit(); } });
$('back').addEventListener('click', back);
$('refresh').addEventListener('click', () => refreshSessions());
$('search').addEventListener('input', renderSessions);
document.querySelectorAll('.filter-btn').forEach(button => button.addEventListener('click', async () => {
  state.filter = button.dataset.filter;
  renderSessions();
  if (state.filter === 'running' || state.filter === 'approval') await refreshSessions(true);
}));
$('stop').addEventListener('click', async () => {
  if (!state.active || !confirm('Stop the current JCode turn?')) return;
  try { await post(`/api/sessions/${encodeURIComponent(state.active)}/cancel`); setActivity('done'); toast('Stop request sent'); }
  catch (error) { toast(error.message); }
});
$('rename').addEventListener('click', async () => {
  if (!state.active) return;
  const value = prompt('Rename this session', $('session-title').textContent);
  if (!value?.trim()) return;
  try { await post(`/api/sessions/${encodeURIComponent(state.active)}/rename`, { title: value.trim() }); await refreshSessions(); }
  catch (error) { toast(error.message); }
});
$('new-session').addEventListener('click', () => $('new-dialog').showModal());
$('new-cancel').addEventListener('click', () => $('new-dialog').close());
$('new-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  try { const { session } = await post('/api/sessions', { path: $('new-path').value.trim() }); $('new-dialog').close(); await refreshSessions(); await openSession(session.session_id); }
  catch (error) { toast(error.message); }
});
$('notification-settings').addEventListener('click', async () => {
  const dialog = $('notification-dialog');
  await setupNativePushListeners();
  $('notification-status').textContent = pushStatus();
  try {
    const registration = nativeApp ? null : await registerPush();
    const subscription = nativeApp ? null : await registration.pushManager.getSubscription();
    if (nativeApp) {
      const nativeStatus = await request('/api/push/native-status');
      const platform = nativePushPlatform();
      const configured = Boolean(nativeStatus?.configured?.[platform]);
      $('notification-status').textContent = configured
        ? pushStatus()
        : `Native ${platform} push is not configured on this workstation yet.`;
      $('notification-toggle').disabled = !configured && !nativePushToken;
      $('notification-toggle').textContent = nativePushToken ? 'Turn off notifications' : (configured ? 'Enable notifications' : 'Unavailable');
    } else {
      $('notification-status').textContent = subscription ? 'Notifications are on.' : pushStatus();
      $('notification-toggle').disabled = false;
      $('notification-toggle').textContent = subscription ? 'Turn off notifications' : 'Enable notifications';
    }
    if (!nativeApp) $('notification-toggle').textContent = subscription ? 'Turn off notifications' : 'Enable notifications';
  } catch (error) {
    $('notification-status').textContent = error.message;
    $('notification-toggle').disabled = true;
    $('notification-toggle').textContent = 'Unavailable';
  }
  dialog.showModal();
});
$('notification-toggle').addEventListener('click', togglePushNotifications);
$('notification-close').addEventListener('click', () => $('notification-dialog').close());
$('notification-dialog').addEventListener('click', (event) => { if (event.target === $('notification-dialog')) $('notification-dialog').close(); });
$('report-issue').addEventListener('click', () => { $('report-status').textContent = ''; $('report-dialog').showModal(); $('report-title').focus(); });
$('report-close').addEventListener('click', () => $('report-dialog').close());
$('report-cancel').addEventListener('click', () => $('report-dialog').close());
$('report-dialog').addEventListener('click', (event) => { if (event.target === $('report-dialog')) $('report-dialog').close(); });
$('report-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const status = $('report-status');
  const submitButton = $('report-form').querySelector('button[type="submit"]');
  submitButton.disabled = true; status.textContent = 'Submitting…';
  try {
    const result = await post('/api/issue-report', { title: $('report-title').value.trim(), description: $('report-body').value.trim(), diagnostics: $('report-include-session').checked && state.active ? `Selected session: ${state.active}` : undefined });
    status.textContent = result.submitted ? 'Report submitted. Thank you.' : `Report saved locally as ${result.reportId}. GitHub submission is not configured on this workstation.`;
    if (result.url) { const link = document.createElement('a'); link.href = result.url; link.target = '_blank'; link.rel = 'noopener'; link.textContent = ' Open report'; status.append(link); }
    $('report-form').reset();
  } catch (error) { status.textContent = error.message; }
  finally { submitButton.disabled = false; }
});
$('logout').addEventListener('click', async () => { await post('/api/logout').catch(() => {}); state.eventSource?.close(); state.streamGeneration++; state.active = null; showLogin(); });
window.addEventListener('popstate', () => {
  if (history.state?.jcodeMobile === 'chat' && history.state.sessionId) openSession(history.state.sessionId, { updateHistory: false });
  else showSessionList();
});
if (nativeApp) {
  if (typeof capacitorApp?.addListener === 'function') capacitorApp.addListener('backButton', nativeBack);
  else document.addEventListener('backbutton', nativeBack);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && !app.classList.contains('hidden')) { refreshSessions(true); if (state.active) { loadHistory(); loadUsage(state.active); loadSettings(state.active); } } });
setInterval(() => { if (!document.hidden && !app.classList.contains('hidden')) { refreshSessions(true); if (state.active) { loadUsage(state.active); loadSettings(state.active); } } }, 20_000);
(async () => {
  restoreNativePushToken();
  try {
    if (nativeApp && !storedEndpoint()) { showEndpointSetup(); return; }
    const { authenticated } = await request('/api/auth');
    if (!authenticated) { showLogin(); return; }
    showApp();
    const restoredChat = history.state?.jcodeMobile === 'chat' && history.state.sessionId
      ? { jcodeMobile: 'chat', sessionId: history.state.sessionId }
      : null;
    const requestedSession = new URLSearchParams(location.search).get('session');
    if (restoredChat) {
      openSessionHistory({ jcodeMobile: 'list' }, true);
      openSessionHistory(restoredChat);
    } else if (!history.state?.jcodeMobile) openSessionHistory({ jcodeMobile: 'list' }, true);
    await refreshSessions();
    const last = sessionStorage.getItem('jcode-mobile-session');
    const targetSession = requestedSession || restoredChat?.sessionId || last;
    if (targetSession && state.sessions.some(s => s.session_id === targetSession)) await openSession(targetSession, { updateHistory: !restoredChat && !requestedSession });
  } catch (error) {
    if (nativeApp && error instanceof TypeError) showEndpointSetup('Could not reach the saved workstation address. Check your private network, then verify the address.');
    else showLogin();
  }
})();
