// Entry point: authentication, navigation, and wiring between views.
import { $, toast, dismissImageViewer, closeImageViewerForHistory } from './dom.js';
import { request, post, nativeApp, capacitorApp, storedEndpoint, saveEndpoint, forgetEndpoint, normalizeEndpoint, setUnauthorizedHandler } from './api.js';
import { state, findSession } from './state.js';
import { initSessions, refreshSessions, renderSessions } from './sessions.js';
import { initChat, openChat, closeChat, renderHeader, resumeAfterBackground, rerender, loadTail } from './chat.js';
import { initComposer, setComposerEnabled, applyEnterPreference, insertText, updateSendState } from './composer.js';
import { initDialogs, initPanels, loadSettings, resetModel, openSettings, openNewSession } from './panels.js';

if (nativeApp) document.documentElement.classList.add('native-app');
const app = $('app');
const REACHABILITY_HELP = 'Could not reach the saved workstation address. Check your private network, then verify the address.';

// ---------- screens ----------

function showScreen(name) {
  $('endpoint-setup').classList.toggle('hidden', name !== 'endpoint');
  $('login').classList.toggle('hidden', name !== 'login');
  app.classList.toggle('hidden', name !== 'app');
}

function showEndpointSetup(message = '') {
  showScreen('endpoint');
  $('endpoint').value = storedEndpoint();
  $('endpoint-error').textContent = message;
  $('endpoint-forget').classList.toggle('hidden', !storedEndpoint());
  $('endpoint').focus();
}

function showLogin(message = '') {
  closeChat();
  showScreen('login');
  $('login-error').textContent = message;
}
setUnauthorizedHandler(() => showLogin());

// ---------- navigation ----------

const sessionUrl = (id = '') => {
  const url = new URL(location.href);
  if (id) url.searchParams.set('session', id); else url.searchParams.delete('session');
  return `${url.pathname}${url.search}${url.hash}`;
};

async function openSession(id, { push = true } = {}) {
  if (push) {
    const entry = { jcodeMobile: 'chat', sessionId: id };
    if (history.state?.jcodeMobile === 'chat') history.replaceState(entry, '', sessionUrl(id));
    else history.pushState(entry, '', sessionUrl(id));
  }
  state.active = id;
  sessionStorage.setItem('jcode-mobile-session', id);
  app.classList.add('in-chat');
  resetModel();
  setComposerEnabled(true);
  renderSessions();
  const loading = openChat(id);
  void loadSettings(id);
  await loading;
}

function showSessionList() {
  app.classList.remove('in-chat');
  state.active = null;
  closeChat();
  setComposerEnabled(false);
  renderHeader();
  renderSessions();
}

function back() {
  if (history.state?.jcodeMobile === 'chat') history.back();
  else { history.replaceState({ jcodeMobile: 'list' }, '', sessionUrl()); showSessionList(); }
}

function nativeBack(event = {}) {
  if (dismissImageViewer()) return;
  const openDialog = [...document.querySelectorAll('dialog[open]')].at(-1);
  if (openDialog) { openDialog.close(); return; }
  if (state.active || app.classList.contains('in-chat')) {
    if (event.canGoBack === false && history.state?.jcodeMobile !== 'chat') { showSessionList(); return; }
    back();
    return;
  }
  capacitorApp?.exitApp?.();
}

window.addEventListener('popstate', () => {
  // Back from the image viewer lands on the same chat entry; only the overlay closes.
  if (closeImageViewerForHistory() && history.state?.jcodeMobile === 'chat' && history.state.sessionId === state.active) return;
  if (history.state?.jcodeMobile === 'chat' && history.state.sessionId) void openSession(history.state.sessionId, { push: false });
  else showSessionList();
});
if (nativeApp) {
  if (typeof capacitorApp?.addListener === 'function') capacitorApp.addListener('backButton', nativeBack);
  else document.addEventListener('backbutton', nativeBack);
}

// ---------- wiring ----------

initDialogs();
initSessions({ open: (id) => void openSession(id) });
initChat({
  onTurnDone: () => { void refreshSessions({ quiet: true }); if (state.active) void loadSettings(state.active); },
  onModelInfo: () => { if (state.active) void loadSettings(state.active); }
});
initComposer({ openSession: (id) => openSession(id), refreshSessions: () => refreshSessions({ quiet: true }), back });
initPanels({
  onPrefsChanged: ({ reloadSessions = false } = {}) => { applyEnterPreference(); rerender(); if (reloadSessions) void refreshSessions({ quiet: true }); },
  onCreated: async (session) => { await refreshSessions({ quiet: true }); if (session?.session_id) await openSession(session.session_id); },
  onLogout: async () => { await post('/api/logout').catch(() => {}); showLogin(); },
  onEndpoint: () => showEndpointSetup(),
  insertText
});

document.addEventListener('sessions-updated', () => { if (state.active) renderHeader(); });
$('back').addEventListener('click', back);
$('refresh').addEventListener('click', () => refreshSessions().catch((error) => toast(error.message, { error: true })));
$('open-settings').addEventListener('click', openSettings);
$('new-session').addEventListener('click', () => openNewSession(findSession(state.active)?.working_dir || ''));
$('session-heading').addEventListener('click', () => { if (state.active) void loadTail({ force: true }); });

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('login-error').textContent = '';
  try {
    await post('/api/login', { password: $('password').value });
    $('password').value = '';
    await enterApp();
  } catch (error) {
    if (nativeApp && error instanceof TypeError) showEndpointSetup(REACHABILITY_HELP);
    else $('login-error').textContent = error.message;
  }
});
$('toggle-password').addEventListener('click', () => {
  const input = $('password');
  const visible = input.type === 'text';
  input.type = visible ? 'password' : 'text';
  $('toggle-password').textContent = visible ? 'Show' : 'Hide';
  $('toggle-password').setAttribute('aria-pressed', String(!visible));
});
$('endpoint-form').addEventListener('submit', (event) => {
  event.preventDefault();
  try { saveEndpoint(normalizeEndpoint($('endpoint').value)); location.reload(); }
  catch (error) { $('endpoint-error').textContent = error.message; }
});
$('endpoint-forget').addEventListener('click', () => { forgetEndpoint(); $('endpoint').value = ''; $('endpoint-forget').classList.add('hidden'); });
$('login-endpoint-settings').addEventListener('click', () => showEndpointSetup());

document.addEventListener('visibilitychange', () => {
  if (document.hidden || app.classList.contains('hidden')) return;
  void refreshSessions({ quiet: true });
  resumeAfterBackground();
});
setInterval(() => { if (!document.hidden && !app.classList.contains('hidden')) void refreshSessions({ quiet: true }); }, 20_000);

// ---------- startup ----------

async function enterApp() {
  showScreen('app');
  setComposerEnabled(false);
  await refreshSessions();
  const requested = new URLSearchParams(location.search).get('session');
  const restored = history.state?.jcodeMobile === 'chat' ? history.state.sessionId : null;
  const target = requested || restored || sessionStorage.getItem('jcode-mobile-session');
  if (!history.state?.jcodeMobile) history.replaceState({ jcodeMobile: 'list' }, '', sessionUrl());
  if (target && (requested || restored || findSession(target))) {
    if (history.state?.jcodeMobile !== 'chat') history.pushState({ jcodeMobile: 'chat', sessionId: target }, '', sessionUrl(target));
    await openSession(target, { push: false });
  }
}

(async () => {
  try {
    if (nativeApp && !storedEndpoint()) { showEndpointSetup(); return; }
    const { authenticated } = await request('/api/auth');
    if (!authenticated) { showLogin(); return; }
    await enterApp();
  } catch (error) {
    if (nativeApp && error instanceof TypeError) showEndpointSetup(REACHABILITY_HELP);
    else if (!app.classList.contains('hidden')) toast(error.message, { error: true });
    else showLogin();
  }
  updateSendState();
})();
