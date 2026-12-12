// Shared client state, user preferences, and session status helpers.
const touchDevice = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

export const state = {
  sessions: [],
  sessionLimit: 100,
  showArchived: false,
  filter: 'all',
  active: null
};

const PREF_KEY = 'jcode-mobile-prefs';
const defaults = {
  // On phones Enter inserts a newline; the Send button sends.
  enterSends: !touchDevice,
  expandWork: false
};
export const prefs = { ...defaults, ...safeParse(localStorage.getItem(PREF_KEY)) };
export function setPref(name, value) {
  prefs[name] = value;
  localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
}
function safeParse(value) { try { return JSON.parse(value) || {}; } catch { return {}; } }

export function sessionLabel(session) {
  if (!session) return 'Session';
  return session.title || session.agent_label || (session.working_dir || '').split('/').filter(Boolean).pop() || String(session.session_id).slice(0, 10);
}

export function shortId(session) {
  const value = String(session?.session_id || '');
  return (value.split('_').filter(Boolean).pop() || value).slice(0, 8);
}

/** running | background | approval | idle | unknown */
export function sessionStatus(session) {
  const text = ['live_status', 'activity_state', 'status', 'state', 'activity', 'turn_status', 'agent_status']
    .map((field) => session?.[field]).filter((value) => value !== undefined && value !== null)
    .map((value) => String(value).trim().toLowerCase()).join(' ');
  if (/permission|approval|input.required|waiting.for.user/.test(text)) return 'approval';
  if (/background|waiting[._ -]+for[._ -]+background/.test(text)) return 'background';
  if (/\b(run|running|work|working|busy|stream|streaming|generat\w*|execut\w*|active|thinking|processing|responding|pending|queued|in[._ -]?progress|continuing)\b/.test(text)) return 'running';
  if (/\b(idle|done|completed|finished|ready|stopped|disconnected|closed)\b/.test(text)) return 'idle';
  return 'unknown';
}

export const STATUS_LABELS = { running: 'Working', background: 'Background', approval: 'Review', idle: 'Done', unknown: 'Idle' };
export const isWorking = (session) => ['running', 'background'].includes(sessionStatus(session));
export const isConnected = (session) => session?.user_connected === true;
export const recency = (session) => Math.max(Number(session?.updated_at_ms) || 0, Number(session?.last_active_at_ms) || 0);
export const findSession = (id) => state.sessions.find((session) => session.session_id === id);
