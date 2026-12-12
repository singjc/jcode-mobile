// Workstation API client. The web app talks to its own origin; the native
// (Capacitor) app talks to the saved private HTTPS workstation address.
const capacitor = window.Capacitor;
export const capacitorApp = capacitor?.Plugins?.App || capacitor?.registerPlugin?.('App');
const nativeLocalOrigin = ['http:', 'https:'].includes(location.protocol) && location.hostname === 'localhost' && !location.port;
export const nativeApp = Boolean(capacitor?.isNativePlatform?.()) || location.protocol === 'capacitor:' || nativeLocalOrigin;

const ENDPOINT_KEY = 'jcode-mobile-endpoint';
export const storedEndpoint = () => localStorage.getItem(ENDPOINT_KEY) || '';
export const saveEndpoint = (value) => localStorage.setItem(ENDPOINT_KEY, value);
export const forgetEndpoint = () => localStorage.removeItem(ENDPOINT_KEY);

export function normalizeEndpoint(value) {
  let url;
  try { url = new URL(String(value || '').trim()); }
  catch { throw new Error('Enter a valid HTTPS workstation address.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Use an HTTPS workstation address.');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

export function apiRoute(route) {
  if (!nativeApp) return route;
  const endpoint = storedEndpoint();
  if (!endpoint) throw new Error('Set the workstation address first.');
  return `${endpoint}${route}`;
}

let onUnauthorized = () => {};
export function setUnauthorizedHandler(handler) { onUnauthorized = handler; }

export async function request(route, options = {}) {
  const response = await fetch(apiRoute(route), {
    credentials: nativeApp ? 'include' : 'same-origin',
    cache: 'no-store',
    ...options,
    ...(options.body ? { headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } } : {})
  });
  let data;
  try { data = await response.json(); }
  catch { throw Object.assign(new Error('Unexpected server response'), { status: response.status }); }
  if (!response.ok) {
    if (response.status === 401) onUnauthorized();
    throw Object.assign(new Error(data?.error || `Request failed (${response.status})`), { status: response.status });
  }
  return data;
}

export const post = (route, value = {}) => request(route, { method: 'POST', body: JSON.stringify(value) });
export const sessionPath = (id, op) => `/api/sessions/${encodeURIComponent(id)}/${op}`;
export const sessionPost = (id, op, value) => post(sessionPath(id, op), value);
export const sessionGet = (id, op, params) => request(`${sessionPath(id, op)}${params ? `?${new URLSearchParams(params)}` : ''}`);

/** Binary GET (images) with the same credentials as `request`. */
export async function requestBlob(route) {
  const response = await fetch(apiRoute(route), { credentials: nativeApp ? 'include' : 'same-origin' });
  if (response.status === 401) onUnauthorized();
  if (!response.ok) throw Object.assign(new Error(`Request failed (${response.status})`), { status: response.status });
  return response.blob();
}

export function eventSource(id) {
  return new EventSource(apiRoute(sessionPath(id, 'stream')), nativeApp ? { withCredentials: true } : undefined);
}
