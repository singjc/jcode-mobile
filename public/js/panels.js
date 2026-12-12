// Dialog-based panels: model/usage, plan, files, settings, report, new session, prompts.
import { $, el, button, toast, openDialog, closeOnBackdrop } from './dom.js';
import { request, post, sessionGet, sessionPost, nativeApp } from './api.js';
import { state, prefs, setPref } from './state.js';
import { recentDirectories } from './sessions.js';

export function initDialogs() {
  for (const dialog of document.querySelectorAll('dialog')) {
    closeOnBackdrop(dialog);
    for (const close of dialog.querySelectorAll('[data-close]')) close.addEventListener('click', () => dialog.close());
  }
}

// ---------- generic ask / confirm ----------

/** Resolve with the entered text (input mode), true (confirm), or null when cancelled. */
export function ask({ title, message = '', input = null, ok = 'OK', danger = false }) {
  const dialog = $('ask-dialog');
  $('ask-title').textContent = title;
  $('ask-message').textContent = message;
  const field = $('ask-input');
  field.classList.toggle('hidden', input === null);
  field.value = input ?? '';
  const okButton = $('ask-ok');
  okButton.textContent = ok;
  okButton.className = danger ? 'danger' : 'primary';
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      $('ask-form').removeEventListener('submit', onSubmit);
      $('ask-cancel').removeEventListener('click', onCancel);
      dialog.removeEventListener('close', onCancel);
      if (dialog.open) dialog.close();
      resolve(value);
    };
    const onSubmit = (event) => {
      event.preventDefault();
      if (input !== null && !field.value.trim()) return;
      finish(input === null ? true : field.value.trim());
    };
    const onCancel = () => finish(null);
    $('ask-form').addEventListener('submit', onSubmit);
    $('ask-cancel').addEventListener('click', onCancel);
    dialog.addEventListener('close', onCancel);
    dialog.showModal();
    if (input !== null) { field.focus(); field.select(); }
  });
}

// ---------- model, effort, usage ----------

let settings = null;
let settingsFor = null;

const formatCount = (value) => Number.isFinite(value) ? new Intl.NumberFormat().format(value) : '–';

function shortModel(id) {
  if (!id) return 'Model';
  return String(id).split('/').pop().replace(/^claude-/, '').slice(0, 22);
}

export function resetModel() {
  settings = null;
  settingsFor = null;
  $('model-summary').textContent = 'Model';
}

export async function loadSettings(id) {
  if (!id) return;
  try {
    const data = await sessionGet(id, 'settings');
    if (state.active !== id) return;
    settings = data.settings;
    settingsFor = id;
    $('model-summary').textContent = settings?.available ? shortModel(settings.current_model) : 'Model';
    if ($('model-controls').open) renderSettings();
  } catch { /* the model chip stays generic */ }
}

function renderModelOptions() {
  const select = $('model-select');
  const query = $('model-filter').value.trim().toLowerCase();
  const models = Array.isArray(settings?.models) ? settings.models : [];
  const visible = models.filter((model) => !query || [model.id, model.provider].filter(Boolean).join(' ').toLowerCase().includes(query));
  select.replaceChildren();
  for (const model of visible) {
    const option = el('option', '', model.provider ? `${model.id} · ${model.provider}` : model.id);
    option.value = model.id;
    option.disabled = model.available === false;
    select.append(option);
  }
  if (settings?.current_model && !visible.some((model) => model.id === settings.current_model)) {
    const option = el('option', '', settings.current_model);
    option.value = settings.current_model;
    select.prepend(option);
  }
  if (!select.options.length) select.append(el('option', '', 'No models reported'));
  select.value = settings?.current_model || '';
}

function renderSettings() {
  const effort = $('effort-select');
  effort.replaceChildren();
  const disabled = !settings?.available;
  $('model-filter').disabled = disabled;
  $('model-select').disabled = disabled || !settings.supports_model;
  effort.disabled = disabled || !settings.supports_effort;
  if (disabled) {
    $('model-select').replaceChildren(el('option', '', 'Not available'));
    effort.append(el('option', '', 'Not available'));
    $('model-note').textContent = settings?.reason || 'Model controls are unavailable.';
    $('model-accounts').textContent = '';
    return;
  }
  renderModelOptions();
  const choose = el('option', '', 'Default');
  choose.value = '';
  effort.append(choose);
  for (const value of settings.effort_options || []) {
    const option = el('option', '', value[0].toUpperCase() + value.slice(1));
    option.value = value;
    effort.append(option);
  }
  effort.value = settings.current_effort || '';
  $('model-note').textContent = `${[settings.current_provider, settings.current_model].filter(Boolean).join(' · ')}. Changes apply to the next turn.`;
  const accounts = (settings.accounts || []).filter((account) => account?.label).map((account) => [account.provider, account.label, account.email && `(${account.email})`].filter(Boolean).join(' '));
  $('model-accounts').textContent = settings.current_account ? `Account: ${settings.current_account}${accounts.length > 1 ? ` · Detected: ${accounts.join(', ')}` : ''}` : (accounts.length ? `Detected accounts: ${accounts.join(', ')}` : '');
}

async function loadUsage(id) {
  try {
    const { runtime } = await sessionGet(id, 'runtime');
    if (!runtime?.available) { $('usage-model').textContent = runtime?.reason || 'Not available'; return; }
    const usage = runtime.token_usage;
    $('usage-model').textContent = [runtime.provider, runtime.model].filter(Boolean).join(' · ') || '–';
    $('usage-tokens').textContent = usage ? `${formatCount(usage.input)} in · ${formatCount(usage.output)} out` : 'None observed yet';
    $('usage-routes').textContent = Number.isFinite(runtime.route_count) ? `${formatCount(runtime.available_routes)} of ${formatCount(runtime.route_count)} available` : '–';
    $('usage-turns').textContent = Number.isFinite(runtime.tracked_turns) ? formatCount(runtime.tracked_turns) : '–';
  } catch { $('usage-model').textContent = 'Usage unavailable'; }
}

export async function openModelPanel() {
  const id = state.active;
  if (!id) return;
  openDialog('model-controls');
  if (settingsFor !== id) await loadSettings(id);
  renderSettings();
  void loadUsage(id);
}

async function changeSetting(field, value) {
  const id = state.active;
  if (!id || !value) return;
  try {
    await sessionPost(id, 'settings', { [field]: value });
    toast(field === 'model' ? 'Model changed for the next turn' : 'Reasoning effort changed');
    await loadSettings(id);
    renderSettings();
  } catch (error) { toast(error.message, { error: true }); await loadSettings(id); renderSettings(); }
}

// ---------- plan / todos ----------

export async function openTodos() {
  const id = state.active;
  const body = $('todos-body');
  body.replaceChildren(el('p', 'note', 'Loading…'));
  openDialog('todos-dialog');
  try {
    const { todos } = await sessionGet(id, 'todos');
    const items = Array.isArray(todos?.todos) ? todos.todos : Array.isArray(todos) ? todos : [];
    if (!items.length) { body.replaceChildren(el('p', 'note', 'This session has no plan yet.')); return; }
    const groups = new Map();
    for (const item of items) {
      const group = item.group || item.lane || 'Plan';
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push(item);
    }
    const fragment = document.createDocumentFragment();
    const done = items.filter((item) => item.status === 'completed').length;
    fragment.append(el('p', 'note', `${done} of ${items.length} done`));
    for (const [group, list] of groups) {
      if (groups.size > 1) fragment.append(el('h3', 'sheet-subtitle', group));
      const ul = el('ul', 'todo-list');
      for (const item of list) {
        const li = el('li', `todo todo-${item.status || 'pending'}`);
        li.append(el('span', 'todo-mark', item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '◐' : '○'));
        const text = el('span', 'todo-text');
        text.append(el('strong', '', item.content || item.name || 'Task'));
        if (item.description) text.append(el('small', '', item.description));
        li.append(text);
        ul.append(li);
      }
      fragment.append(ul);
    }
    body.replaceChildren(fragment);
  } catch (error) { body.replaceChildren(el('p', 'note error', error.message)); }
}

// ---------- files ----------

let fileMode = 'files';
let currentFile = null;
let insertIntoPrompt = () => {};

export async function openFiles(initialQuery = '', mode = 'files') {
  setFileMode(mode);
  showFileResults();
  $('files-query').value = initialQuery;
  openDialog('files-dialog');
  $('files-query').focus();
  if (initialQuery || mode === 'files') await runFileSearch();
}

function setFileMode(mode) {
  fileMode = mode;
  for (const segment of document.querySelectorAll('#files-form .segment')) {
    const active = segment.dataset.mode === mode;
    segment.classList.toggle('active', active);
    segment.setAttribute('aria-pressed', String(active));
  }
  $('files-query').placeholder = mode === 'files' ? 'Find files by name' : 'Search text in the project';
}

function showFileResults() {
  $('file-viewer').classList.add('hidden');
  $('files-results').classList.remove('hidden');
  $('files-form').classList.remove('hidden');
  $('files-back').classList.add('hidden');
  $('files-title').textContent = 'Files';
}

let searchTimer;
async function runFileSearch() {
  const id = state.active;
  const query = $('files-query').value.trim();
  const results = $('files-results');
  if (fileMode === 'text' && !query) { results.replaceChildren(el('p', 'note', 'Type text to search for.')); return; }
  results.replaceChildren(el('p', 'note', 'Searching…'));
  try {
    const fragment = document.createDocumentFragment();
    if (fileMode === 'files') {
      const { paths } = await sessionGet(id, 'files', { q: query, limit: 80 });
      if (!paths?.length) fragment.append(el('p', 'note', 'No files found.'));
      for (const filePath of paths || []) fragment.append(fileRow(filePath, filePath));
    } else {
      const { matches } = await sessionGet(id, 'search', { q: query });
      if (!matches?.length) fragment.append(el('p', 'note', 'No matches.'));
      for (const match of matches || []) fragment.append(fileRow(match.path, `${match.path}:${match.line}`, match.preview));
    }
    results.replaceChildren(fragment);
  } catch (error) { results.replaceChildren(el('p', 'note error', error.message)); }
}

function fileRow(filePath, title, preview) {
  const row = button('', 'file-row', () => void viewFile(filePath));
  row.append(el('strong', '', title));
  if (preview) row.append(el('code', '', preview.trim().slice(0, 200)));
  return row;
}

async function viewFile(filePath) {
  const id = state.active;
  $('files-results').classList.add('hidden');
  $('files-form').classList.add('hidden');
  $('file-viewer').classList.remove('hidden');
  $('files-back').classList.remove('hidden');
  $('files-title').textContent = filePath.split('/').pop();
  $('file-meta').textContent = filePath;
  $('file-content').textContent = 'Loading…';
  currentFile = filePath;
  try {
    const { file } = await sessionGet(id, 'file', { path: filePath });
    $('file-content').textContent = file?.content ?? '';
    $('file-meta').textContent = `${filePath}${Number.isFinite(file?.size) ? ` · ${new Intl.NumberFormat().format(file.size)} bytes` : ''}${file?.truncated ? ' · truncated' : ''}`;
  } catch (error) { $('file-content').textContent = error.message; }
}

// ---------- settings ----------

let notificationsAvailable = !nativeApp && 'serviceWorker' in navigator && 'PushManager' in window;
async function pushRegistration() {
  if (!notificationsAvailable) throw new Error('Notifications are not supported here.');
  return navigator.serviceWorker.register('/sw.js');
}
function base64ToBytes(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  return Uint8Array.from(atob(normalized), (character) => character.charCodeAt(0));
}
async function refreshNotificationStatus() {
  const status = $('notification-status');
  const toggle = $('notification-toggle');
  try {
    const subscription = await (await pushRegistration()).pushManager.getSubscription();
    status.textContent = subscription ? 'Notifications are on.' : Notification.permission === 'denied' ? 'Notifications are blocked in this browser.' : 'Notifications are off.';
    toggle.textContent = subscription ? 'Turn off notifications' : 'Enable notifications';
    toggle.disabled = false;
  } catch (error) { status.textContent = error.message; toggle.disabled = true; }
}
async function toggleNotifications() {
  const toggle = $('notification-toggle');
  toggle.disabled = true;
  try {
    const registration = await pushRegistration();
    const existing = await registration.pushManager.getSubscription();
    if (existing) {
      await post('/api/push/unsubscribe', { endpoint: existing.endpoint });
      await existing.unsubscribe();
    } else {
      const config = await request('/api/push/config');
      if ((await Notification.requestPermission()) !== 'granted') throw new Error('Notification permission was not granted.');
      const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64ToBytes(config.publicKey) });
      await post('/api/push/subscribe', subscription.toJSON());
    }
  } catch (error) { toast(error.message, { error: true }); }
  await refreshNotificationStatus();
}

export function openSettings() {
  $('pref-enter-sends').checked = prefs.enterSends;
  $('pref-expand-work').checked = prefs.expandWork;
  $('pref-archived').checked = state.showArchived;
  openDialog('settings-dialog');
  if (notificationsAvailable) void refreshNotificationStatus();
}

// ---------- report, new session ----------

export function openReport() {
  $('report-status').textContent = '';
  $('report-include-session').closest('label').classList.toggle('hidden', !state.active);
  openDialog('report-dialog');
  $('report-title').focus();
}

export function openNewSession(defaultDir = '') {
  const list = $('recent-dirs');
  list.replaceChildren(...recentDirectories().map((dir) => { const option = el('option'); option.value = dir; return option; }));
  $('new-path').value = defaultDir;
  openDialog('new-dialog');
  $('new-path').focus();
}

export function initPanels({ onPrefsChanged, onCreated, onLogout, onEndpoint, insertText }) {
  insertIntoPrompt = insertText;
  $('model-filter').addEventListener('input', renderModelOptions);
  $('model-select').addEventListener('change', (event) => changeSetting('model', event.target.value));
  $('effort-select').addEventListener('change', (event) => changeSetting('effort', event.target.value));

  $('files-form').addEventListener('submit', (event) => { event.preventDefault(); void runFileSearch(); });
  $('files-query').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(runFileSearch, 350); });
  for (const segment of document.querySelectorAll('#files-form .segment')) segment.addEventListener('click', () => { setFileMode(segment.dataset.mode); void runFileSearch(); });
  $('files-back').addEventListener('click', showFileResults);
  $('file-insert').addEventListener('click', () => { if (currentFile) { insertIntoPrompt(`\`${currentFile}\` `); $('files-dialog').close(); } });

  $('pref-enter-sends').addEventListener('change', (event) => { setPref('enterSends', event.target.checked); onPrefsChanged(); });
  $('pref-expand-work').addEventListener('change', (event) => { setPref('expandWork', event.target.checked); onPrefsChanged(); });
  $('pref-archived').addEventListener('change', (event) => { state.showArchived = event.target.checked; onPrefsChanged({ reloadSessions: true }); });
  $('notification-toggle').addEventListener('click', toggleNotifications);
  $('report-issue').addEventListener('click', () => { $('settings-dialog').close(); openReport(); });
  $('logout').addEventListener('click', () => { $('settings-dialog').close(); onLogout(); });
  $('endpoint-settings').addEventListener('click', () => { $('settings-dialog').close(); onEndpoint(); });

  $('report-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const status = $('report-status');
    const submit = $('report-form').querySelector('button[type="submit"]');
    submit.disabled = true;
    status.textContent = 'Submitting…';
    try {
      const result = await post('/api/issue-report', { title: $('report-title').value.trim(), description: $('report-body').value.trim(), session_id: $('report-include-session').checked && state.active ? state.active : undefined });
      status.textContent = result.submitted ? 'Report submitted. Thank you.' : `Saved locally as ${result.reportId}. GitHub submission is not configured on this workstation.`;
      if (result.url) { const link = el('a', '', ' Open report'); link.href = result.url; link.target = '_blank'; link.rel = 'noopener'; status.append(link); }
      $('report-form').reset();
    } catch (error) { status.textContent = error.message; }
    finally { submit.disabled = false; }
  });

  $('new-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const { session } = await post('/api/sessions', { path: $('new-path').value.trim() });
      $('new-dialog').close();
      await onCreated(session);
    } catch (error) { toast(error.message, { error: true }); }
  });
}
