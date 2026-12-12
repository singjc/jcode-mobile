// Session list (left pane on desktop, home screen on phones).
import { $, el, relativeTime } from './dom.js';
import { request } from './api.js';
import { state, sessionLabel, sessionStatus, STATUS_LABELS, isWorking, isConnected, recency, shortId } from './state.js';

let onOpen = () => {};
export function initSessions({ open }) {
  onOpen = open;
  $('search').addEventListener('input', renderSessions);
  for (const chip of document.querySelectorAll('#session-filters .chip')) {
    chip.addEventListener('click', () => {
      state.filter = chip.dataset.filter;
      renderSessions();
      if (state.filter !== 'all') void refreshSessions({ quiet: true });
    });
  }
}

export function setConnection(good, text) {
  $('connection-text').textContent = text;
  $('connection-dot').className = `dot ${good ? 'dot-good' : 'dot-bad'}`;
}

let inflight = null;
export async function refreshSessions({ quiet = false } = {}) {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const params = new URLSearchParams({ limit: String(state.sessionLimit) });
      if (state.showArchived) params.set('archived', '1');
      const data = await request(`/api/sessions?${params}`);
      state.sessions = data.sessions || [];
      setConnection(true, 'Connected');
      renderSessions();
      document.dispatchEvent(new CustomEvent('sessions-updated'));
    } catch (error) {
      setConnection(false, error.status === 401 ? 'Signed out' : 'Workstation unavailable');
      if (!quiet) throw error;
    } finally { inflight = null; }
  })();
  return inflight;
}

function matchesFilter(session) {
  switch (state.filter) {
    case 'connected': return isConnected(session);
    case 'running': return isWorking(session);
    case 'approval': return sessionStatus(session) === 'approval';
    default: return true;
  }
}

function emptyText() {
  return ({
    connected: 'No sessions are open in a terminal right now.',
    running: 'Nothing is working right now.',
    approval: 'No sessions need review.'
  })[state.filter] || 'No matching sessions.';
}

function row(session) {
  const status = sessionStatus(session);
  const item = el('button', `session-row${session.session_id === state.active ? ' selected' : ''}`);
  item.type = 'button';
  item.title = session.session_id;
  item.setAttribute('aria-label', `Open ${sessionLabel(session)}`);
  const avatar = el('span', `avatar status-${status}`, sessionLabel(session).trim().slice(0, 1).toUpperCase());
  const body = el('span', 'session-body');
  const top = el('span', 'session-top');
  top.append(el('strong', 'session-name', sessionLabel(session)), el('time', 'session-time', relativeTime(recency(session))));
  const project = (session.working_dir || '').replace(/^\/home\/[^/]+/, '~');
  const meta = el('span', 'session-meta', [project || 'No directory', shortId(session)].filter(Boolean).join(' · '));
  body.append(top, meta);
  if (session.activity_detail && status !== 'idle') body.append(el('span', 'session-detail', session.activity_detail));
  const badges = el('span', 'session-badges');
  if (isConnected(session)) badges.append(el('span', 'badge badge-open', 'Open'));
  if (status !== 'idle' && status !== 'unknown') badges.append(el('span', `badge badge-${status}`, STATUS_LABELS[status]));
  if (session.archived) badges.append(el('span', 'badge', 'Archived'));
  item.append(avatar, body, badges);
  item.addEventListener('click', () => onOpen(session.session_id));
  return item;
}

export function renderSessions() {
  const query = $('search').value.trim().toLowerCase();
  const counts = {
    all: state.sessions.length,
    connected: state.sessions.filter(isConnected).length,
    running: state.sessions.filter(isWorking).length,
    approval: state.sessions.filter((session) => sessionStatus(session) === 'approval').length
  };
  for (const [name, value] of Object.entries(counts)) $(`count-${name}`).textContent = String(value);
  for (const chip of document.querySelectorAll('#session-filters .chip')) {
    const active = chip.dataset.filter === state.filter;
    chip.classList.toggle('active', active);
    chip.setAttribute('aria-pressed', String(active));
  }
  const visible = state.sessions
    .filter((session) => matchesFilter(session) && (!query || `${sessionLabel(session)} ${session.working_dir || ''} ${session.session_id}`.toLowerCase().includes(query)))
    .sort((a, b) => Number(sessionStatus(b) === 'approval') - Number(sessionStatus(a) === 'approval') || recency(b) - recency(a));
  const list = $('session-list');
  const fragment = document.createDocumentFragment();
  if (!visible.length) fragment.append(el('p', 'placeholder', emptyText()));
  for (const session of visible) fragment.append(row(session));
  if (state.sessions.length >= state.sessionLimit && state.filter === 'all') {
    const more = el('button', 'load-more', 'Load older sessions');
    more.type = 'button';
    more.addEventListener('click', async () => {
      state.sessionLimit = Math.min(2000, state.sessionLimit + 200);
      more.disabled = true;
      await refreshSessions({ quiet: true });
    });
    fragment.append(more);
  }
  list.replaceChildren(fragment);
}

/** Recent working directories, for the new-session picker. */
export function recentDirectories() {
  const seen = new Set();
  return [...state.sessions].sort((a, b) => recency(b) - recency(a))
    .map((session) => session.working_dir).filter((dir) => dir && !seen.has(dir) && seen.add(dir)).slice(0, 12);
}
