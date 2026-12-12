// Conversation view: paged history, grouped activity, live streaming turn.
import { $, el, toast, frameThrottle } from './dom.js';
import { sessionGet, sessionPost, sessionPath, eventSource, requestBlob } from './api.js';
import { renderMarkdown } from './markdown.js';
import { groupTranscript, summarizeSteps, stepTitle, parseThought } from './messages.js';
import { prefs, findSession, sessionLabel, sessionStatus, STATUS_LABELS, isConnected } from './state.js';

const PAGE = 60;
const OLDER_PAGE = 80;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);

const chat = {
  id: null,
  messages: [],
  images: [],
  hasMore: false,
  mode: 'full',
  total: null,       // server message count (full mode only)
  serverCount: 0,    // messages in `messages` that came from the server
  loadingOlder: false,
  openKeys: new Set(),
  live: null,
  source: null,
  generation: 0,
  retryDelay: 0,
  retryTimer: null,
  pollTimer: null,
  streamState: 'idle',
  activity: 'idle',
  detail: '',
  permissions: new Set(),
  info: null,
  loadPromise: null,
  reloadQueued: false
};

const hooks = { onTurnDone: () => {}, onModelInfo: () => {} };
export function initChat(options) {
  Object.assign(hooks, options);
  const transcript = $('transcript');
  transcript.addEventListener('scroll', () => $('jump-latest').classList.toggle('hidden', nearBottom(400)), { passive: true });
  $('jump-latest').addEventListener('click', () => scrollToBottom(true));
  // A details element toggled by the user keeps its state across re-renders.
  transcript.addEventListener('toggle', (event) => {
    const details = event.target;
    if (!(details instanceof HTMLDetailsElement) || !details.dataset.key) return;
    const key = details.dataset.key;
    if (details.open) { chat.openKeys.add(key); chat.openKeys.delete(`closed:${key}`); fillActivity(details); }
    else { chat.openKeys.delete(key); chat.openKeys.add(`closed:${key}`); }
  }, true);
}

export const activeChat = () => chat.id;
export const isBusy = () => ['thinking', 'working', 'tool', 'review'].includes(chat.activity);
/** True while this client is watching a turn run, so a new prompt should be queued into it. */
export const turnInProgress = () => isBusy() && chat.live !== null && chat.streamState === 'open';

function nearBottom(threshold = 160) {
  const node = $('transcript');
  return node.scrollHeight - node.scrollTop - node.clientHeight < threshold;
}
function scrollToBottom(smooth = false) {
  const node = $('transcript');
  node.scrollTo({ top: node.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
}

// ---------- activity / status ----------

const ACTIVITY_TEXT = { thinking: 'Thinking', working: 'Writing', tool: 'Running tools', review: 'Needs approval', background: 'Background work', reconnecting: 'Reconnecting', offline: 'Live view paused' };
export function setActivity(activity, detail = '') {
  chat.activity = activity;
  chat.detail = detail;
  const line = $('activity-line');
  const visible = activity !== 'idle';
  line.className = `activity-line activity-${activity}${visible ? '' : ' hidden'}`;
  $('activity-text').textContent = ACTIVITY_TEXT[activity] || '';
  $('activity-detail').textContent = detail;
  $('stop').classList.toggle('hidden', !isBusy() && activity !== 'background');
  document.dispatchEvent(new CustomEvent('activity-changed'));
  renderHeader();
}

export function renderHeader() {
  const session = findSession(chat.id) || chat.info;
  $('session-title').textContent = session ? sessionLabel(session) : (chat.id ? 'Session' : 'Select a session');
  $('session-path').textContent = session?.working_dir || chat.id || '';
  const pill = $('session-status');
  const status = isBusy() ? 'running' : chat.activity === 'background' ? 'background' : sessionStatus(session);
  pill.hidden = !chat.id;
  pill.className = `status-pill status-${status}`;
  pill.textContent = `${isConnected(session) ? 'Open · ' : ''}${STATUS_LABELS[status] || 'Idle'}`;
}

// ---------- rendering ----------

// Referenced images are fetched once per session and reused across re-renders.
const imageUrls = new Map();
function loadReferencedImage(img, ref) {
  const id = chat.id;
  const key = `${id}:${ref.m}:${ref.k}`;
  if (!imageUrls.has(key)) {
    imageUrls.set(key, requestBlob(`${sessionPath(id, 'image')}?m=${ref.m}&k=${ref.k}`).then((blob) => URL.createObjectURL(blob)));
  }
  imageUrls.get(key).then((url) => { img.src = url; }).catch(() => { imageUrls.delete(key); img.closest('figure')?.classList.add('image-failed'); });
}
function clearImageCache() {
  for (const pending of imageUrls.values()) pending.then((url) => URL.revokeObjectURL(url)).catch(() => {});
  imageUrls.clear();
}

function openImageViewer(src, alt) {
  const viewer = el('div', 'image-viewer');
  const img = el('img');
  img.src = src;
  img.alt = alt;
  viewer.append(img);
  viewer.addEventListener('click', () => viewer.remove());
  document.body.append(viewer);
}

function figure(image) {
  const type = String(image?.media_type || '').toLowerCase();
  const inline = typeof image?.data === 'string' && image.data;
  if (!IMAGE_TYPES.has(type) || (!inline && !image?.ref)) return null;
  const node = el('figure', 'chat-figure');
  const img = el('img');
  if (inline) img.src = `data:${type};base64,${image.data}`;
  else loadReferencedImage(img, image.ref);
  img.addEventListener('click', () => { if (img.src) openImageViewer(img.src, img.alt); });
  img.alt = image.label || 'Attached image';
  img.loading = 'lazy';
  img.decoding = 'async';
  node.append(img);
  if (image.label) node.append(el('figcaption', '', image.label));
  return node;
}

function userBlock(content, images = [], tag = '') {
  const node = el('article', 'msg msg-user');
  if (content) node.append(el('div', 'bubble', content));
  for (const image of images) { const fig = figure(image); if (fig) node.append(fig); }
  if (tag) node.append(el('span', 'msg-tag', tag));
  return node;
}

function answerBlock(content, images = []) {
  const node = el('article', 'msg msg-answer');
  const body = el('div', 'markdown-content');
  renderMarkdown(body, content);
  node.append(body);
  for (const image of images) { const fig = figure(image); if (fig) node.append(fig); }
  return node;
}

function stepNode(step) {
  if (step.kind === 'thought') {
    const node = el('div', 'step step-thought');
    for (const title of step.titles || [step.content]) node.append(el('p', '', title));
    return node;
  }
  if (step.kind === 'progress') {
    const node = el('div', 'step step-progress markdown-content');
    renderMarkdown(node, step.content);
    return node;
  }
  const details = el('details', `step step-${step.kind}`);
  const summary = el('summary');
  summary.append(el('span', 'step-icon', step.kind === 'tool' ? '⚙' : 'ℹ'), el('span', 'step-title', stepTitle(step)));
  if (step.running) summary.append(el('span', 'spinner', ''));
  details.append(summary);
  details.addEventListener('toggle', () => {
    if (!details.open || details.dataset.filled) return;
    details.dataset.filled = '1';
    if (step.kind === 'tool') details.append(el('pre', 'step-output', step.content || 'No output'));
    else { const body = el('div', 'step-body markdown-content'); renderMarkdown(body, step.content); details.append(body); }
  });
  return details;
}

function fillActivity(details) {
  if (details.dataset.filled || !details._steps) return;
  details.dataset.filled = '1';
  const list = el('div', 'activity-steps');
  for (const step of details._steps) list.append(stepNode(step));
  details.append(list);
}

function activityBlock(steps, key, { live = false, label } = {}) {
  const details = el('details', `activity${live ? ' activity-live' : ''}`);
  details.dataset.key = key;
  details._steps = steps;
  const summary = el('summary');
  summary.append(el('span', 'chevron', '›'));
  const running = live || steps.some((step) => step.running);
  if (running) summary.append(el('span', 'spinner', ''));
  summary.append(el('span', 'activity-label', label || `${running ? 'Working' : 'Worked'} · ${summarizeSteps(steps)}`));
  const latest = steps.at(-1);
  if (latest) summary.append(el('span', 'activity-latest', stepTitle(latest)));
  details.append(summary);
  if (chat.openKeys.has(key) || (prefs.expandWork && !chat.openKeys.has(`closed:${key}`))) {
    details.open = true;
    fillActivity(details);
  }
  return details;
}

function renderTranscript({ preserve = 'bottom' } = {}) {
  const node = $('transcript');
  const wasNearBottom = nearBottom();
  const distanceFromBottom = node.scrollHeight - node.scrollTop;
  const blocks = groupTranscript(chat.messages);
  const anchored = new Map();
  const loose = [];
  for (const image of chat.images) {
    if (Number.isInteger(image.history_message_index)) {
      const list = anchored.get(image.history_message_index) || [];
      list.push(image);
      anchored.set(image.history_message_index, list);
    } else loose.push(image);
  }
  const fragment = document.createDocumentFragment();
  if (chat.hasMore) {
    const older = el('button', 'load-earlier', chat.loadingOlder ? 'Loading…' : 'Load earlier messages');
    older.type = 'button';
    older.id = 'load-earlier';
    older.addEventListener('click', loadOlder);
    fragment.append(older);
  } else if (chat.messages.length) fragment.append(el('p', 'transcript-start', chat.mode === 'condensed' ? 'Start of conversation (condensed view)' : 'Start of conversation'));
  if (chat.mode === 'condensed' && chat.messages.length) fragment.append(el('p', 'transcript-note', 'Large session: showing messages without tool details for speed.'));
  if (chat.imagesOmitted) fragment.append(el('p', 'transcript-note', `${chat.imagesOmitted} older image${chat.imagesOmitted === 1 ? '' : 's'} not loaded to keep this page fast.`));
  if (!chat.messages.length && !chat.live) {
    const empty = el('div', 'empty-state');
    empty.append(el('div', 'empty-icon', '✦'), el('h2', '', 'New conversation'), el('p', '', 'Ask JCode to inspect, explain, or change something in this project.'));
    fragment.append(empty);
  }
  for (const block of blocks) {
    if (block.type === 'user') fragment.append(userBlock(block.content, anchored.get(block.index)));
    else if (block.type === 'answer') fragment.append(answerBlock(block.content, anchored.get(block.index)));
    else {
      fragment.append(activityBlock(block.steps, block.key));
      // Images a tool produced (screenshots, previews) stay visible below the collapsed work.
      const toolImages = block.steps.flatMap((step) => anchored.get(step.index) || []);
      if (toolImages.length) {
        const gallery = el('div', 'tool-images');
        for (const image of toolImages) { const fig = figure(image); if (fig) gallery.append(fig); }
        fragment.append(gallery);
      }
    }
  }
  for (const image of loose) { const fig = figure(image); if (fig) fragment.append(fig); }
  if (chat.live) fragment.append(liveNode());
  node.replaceChildren(fragment);
  if (preserve === 'older') node.scrollTop = node.scrollHeight - distanceFromBottom;
  else if (preserve === 'bottom' || wasNearBottom) scrollToBottom();
  observeLoadEarlier();
}

let earlierObserver;
function observeLoadEarlier() {
  earlierObserver?.disconnect();
  const target = $('load-earlier');
  if (!target || typeof IntersectionObserver !== 'function') return;
  earlierObserver = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) void loadOlder(); }, { root: $('transcript'), rootMargin: '200px 0px 0px 0px' });
  earlierObserver.observe(target);
}

// ---------- live turn ----------

function ensureLive() {
  if (!chat.live) chat.live = { steps: [], tools: new Map(), answer: '', thinking: null, node: null, answerNode: null, activityNode: null };
  return chat.live;
}

function liveNode() {
  const live = chat.live;
  const wrap = el('div', 'live-turn');
  live.node = wrap;
  live.activityNode = null;
  live.answerNode = null;
  live.activitySignature = null;
  paintLive();
  return wrap;
}

const paintLiveThrottled = frameThrottle(() => { const bottom = nearBottom(); paintLive(); if (bottom) scrollToBottom(); });

function paintLive() {
  const live = chat.live;
  if (!live?.node) return;
  if (live.steps.length || ['thinking', 'tool'].includes(chat.activity)) {
    const label = chat.activity === 'thinking' ? 'Thinking…' : chat.activity === 'tool' ? 'Working…' : `Working · ${summarizeSteps(live.steps)}`;
    const latest = live.steps.at(-1);
    const signature = `${label}|${live.steps.length}|${latest ? stepTitle(latest) : ''}|${live.steps.filter((step) => step.running).length}`;
    if (live.activityNode && live.activitySignature === signature) return paintAnswer(live);
    live.activitySignature = signature;
    const replacement = activityBlock(live.steps, 'live', { live: true, label });
    if (live.activityNode) live.activityNode.replaceWith(replacement);
    else live.node.prepend(replacement);
    live.activityNode = replacement;
  }
  paintAnswer(live);
}

function paintAnswer(live) {
  if (live.answer.trim()) {
    if (!live.answerNode) {
      live.answerNode = el('article', 'msg msg-answer streaming');
      live.answerNode.append(el('div', 'markdown-content'));
      live.node.append(live.answerNode);
    }
    renderMarkdown(live.answerNode.firstChild, live.answer);
  } else if (live.answerNode) { live.answerNode.remove(); live.answerNode = null; }
}

function flushAnswerToStep(live) {
  if (!live.answer.trim()) return;
  const thought = parseThought(live.answer);
  live.steps.push(thought ? { kind: 'thought', titles: thought } : { kind: 'progress', content: live.answer, title: live.answer.split('\n')[0].slice(0, 140) });
  live.answer = '';
}

function updateTool(event) {
  const live = ensureLive();
  flushAnswerToStep(live);
  live.thinking = null;
  const key = event.call_id || `${event.tool_name || event.name || 'tool'}:${live.steps.length}`;
  let step = live.tools.get(key);
  if (!step) {
    step = { kind: 'tool', name: event.tool_name || event.name || 'tool', title: event.tool_name || event.name || 'Tool', content: '', running: true };
    live.tools.set(key, step);
    live.steps.push(step);
  }
  if (event.tool_name || event.name) step.name = event.tool_name || event.name;
  if (event.description) step.title = `${step.name} · ${event.description.split('\n')[0].slice(0, 120)}`;
  const output = [event.output, event.error, event.message].filter((part) => typeof part === 'string' && part).join('\n');
  if (output) step.content = output.slice(-12_000);
  if (event.ev === 'tool_done' || /completed|failed|done/i.test(event.status || '')) step.running = false;
  setActivity('tool', step.title);
}

function handleEvent(event) {
  if (!['session_status', 'model_info', 'models', 'runtime_info', 'connection_phase', 'side_panel_state', 'applet_state', 'mcp_ready'].includes(event.ev)) chat.lastEventAt = Date.now();
  switch (event.ev) {
    case 'message_accepted': ensureLive(); setActivity('thinking'); break;
    case 'reasoning_delta': {
      const live = ensureLive();
      if (!live.thinking) { live.thinking = { kind: 'thought', titles: [''] }; live.steps.push(live.thinking); }
      if (typeof event.text === 'string') {
        const text = (live.thinking.raw || '') + event.text;
        live.thinking.raw = text;
        live.thinking.titles = parseThought(text) || [text.replace(/\*\*/g, '').trim().split('\n').pop() || 'Thinking'];
      }
      setActivity('thinking', live.thinking.titles.at(-1));
      break;
    }
    case 'text_delta':
      if (typeof event.text === 'string') { const live = ensureLive(); live.thinking = null; live.answer += event.text; }
      if (chat.activity !== 'working') setActivity('working');
      break;
    case 'tool_start': case 'tool_exec': case 'tool_input_delta': case 'tool_done': updateTool(event); break;
    case 'permission_request': setActivity('review', event.description || 'Waiting for permission'); addApproval(event); break;
    case 'background_progress':
      setActivity(event.done ? 'idle' : 'background', [event.label, event.summary, Number.isFinite(event.percent) ? `${event.percent}%` : ''].filter(Boolean).join(' · '));
      break;
    case 'background_tool_result': setActivity('background', 'Waiting for a background tool'); break;
    case 'wake_requested': setActivity('background', event.reason ? `Waking: ${event.reason}` : 'Waking up'); break;
    case 'model_info': case 'models': hooks.onModelInfo(); break;
    case 'session_status': {
      const status = sessionStatus({ live_status: event.status });
      if (status === 'approval') setActivity('review', 'Waiting for permission');
      else if (status === 'background') setActivity('background', 'Waiting for background work');
      else if (status === 'running') { if (!isBusy()) setActivity('working'); }
      else if (status === 'idle' && isBusy() && chat.activity !== 'review') setActivity('idle');
      break;
    }
    case 'turn_done':
      setActivity('idle');
      void loadTail({ force: true }).then(() => { chat.live = null; renderTranscript({ preserve: 'auto' }); });
      hooks.onTurnDone();
      return;
    case 'stream_unavailable':
      chat.streamState = 'unavailable';
      setActivity('offline', 'This session is busy in a terminal. Refreshing automatically.');
      startPolling();
      return;
    case 'stream_error':
      scheduleReconnect();
      return;
    default: return;
  }
  chat.retryDelay = 0;
  if (chat.live) paintLiveThrottled();
}

// ---------- stream lifecycle ----------

function closeStream() {
  chat.source?.close();
  chat.source = null;
  clearTimeout(chat.retryTimer);
  chat.generation++;
}

function connectStream() {
  closeStream();
  const id = chat.id;
  if (!id) return;
  const generation = chat.generation;
  let source;
  try { source = eventSource(id); } catch (error) { toast(error.message, { error: true }); return; }
  chat.source = source;
  const current = () => chat.id === id && chat.generation === generation;
  source.addEventListener('open', () => {
    if (!current()) return;
    const wasDown = chat.streamState === 'down';
    chat.streamState = 'open';
    stopPolling();
    if (['reconnecting', 'offline'].includes(chat.activity)) setActivity('idle');
    if (wasDown) void loadTail();
    startPolling();
  });
  source.addEventListener('message', (message) => {
    if (!current()) return;
    let event;
    try { event = JSON.parse(message.data); } catch { return; }
    handleEvent(event);
  });
  source.addEventListener('error', () => {
    if (!current()) return;
    // HTTP errors close the stream permanently; network drops retry on their own.
    if (source.readyState === EventSource.CLOSED) scheduleReconnect();
    else { chat.streamState = 'down'; setActivity('reconnecting', 'Live updates will resume automatically'); }
  });
}

function scheduleReconnect() {
  const id = chat.id;
  closeStream();
  chat.streamState = 'down';
  chat.retryDelay = Math.min(60_000, chat.retryDelay ? chat.retryDelay * 2 : 3_000);
  setActivity('reconnecting', `Retrying live updates in ${Math.round(chat.retryDelay / 1000)}s`);
  startPolling();
  chat.retryTimer = setTimeout(() => { if (chat.id === id && !document.hidden) connectStream(); }, chat.retryDelay);
}

// Refresh the transcript while the stream is down, or while a turn runs: a turn
// owned by a terminal streams only tool events, its text arrives via history.
function startPolling() {
  if (chat.pollTimer) return;
  chat.pollTimer = setInterval(() => {
    if (document.hidden || !chat.id) return;
    if (chat.streamState === 'open' && !isBusy() && chat.activity !== 'background') return;
    void loadTail({ polled: true });
  }, 12_000);
}
function stopPolling() { clearInterval(chat.pollTimer); chat.pollTimer = null; }

// ---------- data ----------

/** Reload the newest page. Concurrent calls coalesce; `force` guarantees a fresh fetch after any in-flight one. */
export function loadTail({ force = false, polled = false } = {}) {
  if (chat.loadPromise) {
    if (force) chat.reloadQueued = true;
    return chat.loadPromise;
  }
  chat.loadPromise = fetchTail({ polled }).finally(() => {
    chat.loadPromise = null;
    if (chat.reloadQueued) { chat.reloadQueued = false; return loadTail(); }
  });
  return chat.loadPromise;
}

async function fetchTail({ polled = false } = {}) {
  const id = chat.id;
  if (!id) return;
  try {
    const limit = Math.min(200, Math.max(PAGE, chat.serverCount));
    const page = await sessionGet(id, 'history', { limit });
    if (chat.id !== id) return;
    const changed = page.messages.length + (page.total ?? 0) !== chat.serverCount + (chat.total ?? 0) || chat.messages.length !== chat.serverCount
      || JSON.stringify(page.messages.at(-1)) !== JSON.stringify(chat.messages.at(-1));
    // Keep earlier pages the user already loaded when the transcript only grew.
    let keep = 0;
    if (Number.isInteger(page.total) && Number.isInteger(chat.total) && page.total >= chat.total && chat.serverCount > page.messages.length) {
      keep = Math.max(0, Math.min(chat.serverCount, (page.total - page.messages.length) - (chat.total - chat.serverCount)));
    }
    const kept = chat.messages.slice(0, keep);
    const keptImages = chat.images.filter((image) => Number.isInteger(image.history_message_index) && image.history_message_index < keep);
    chat.messages = [...kept, ...page.messages];
    chat.images = [...keptImages, ...(page.images || []).map((image) => Number.isInteger(image.history_message_index) ? { ...image, history_message_index: image.history_message_index + keep } : image)];
    chat.serverCount = chat.messages.length;
    chat.total = Number.isInteger(page.total) ? page.total : null;
    chat.hasMore = keep ? chat.hasMore : page.has_more;
    chat.mode = page.mode || 'full';
    chat.imagesOmitted = page.images_omitted || 0;
    // Persisted history caught up with the live block; let new events rebuild it.
    if (polled && changed && chat.live && !chat.live.answer) chat.live = null;
    const last = page.messages.at(-1);
    if (polled && last?.running && !isBusy()) setActivity('tool', last.tool?.name ? `Running ${last.tool.name}` : '');
    // No turn events for a while and the transcript ends with a reply: the turn is over.
    else if (polled && isBusy() && chat.activity !== 'review' && last?.role === 'assistant' && Date.now() - (chat.lastEventAt || 0) > 30_000) setActivity('idle');
    if (changed || !$('transcript').querySelector('.msg, .activity, .empty-state:not(.loading-state)')) renderTranscript({ preserve: 'auto' });
  } catch (error) {
    if (chat.id === id && !chat.messages.length) {
      const failure = el('div', 'empty-state');
      const retry = el('button', 'secondary', 'Try again');
      retry.type = 'button';
      retry.addEventListener('click', () => { void loadTail(); });
      failure.append(el('h2', '', 'Could not load this conversation'), el('p', '', error.message), retry);
      $('transcript').replaceChildren(failure);
    } else if (chat.id === id) toast(error.message, { error: true });
  }
}

async function loadOlder() {
  const id = chat.id;
  if (!id || !chat.hasMore || chat.loadingOlder) return;
  chat.loadingOlder = true;
  const button = $('load-earlier');
  if (button) button.textContent = 'Loading…';
  try {
    const page = await sessionGet(id, 'history', { limit: OLDER_PAGE, before: chat.serverCount });
    if (chat.id !== id) return;
    // If the transcript grew since the last refresh, the page ends that many messages too late.
    const overlap = Number.isInteger(page.total) && Number.isInteger(chat.total) ? Math.max(0, page.total - chat.total) : 0;
    if (overlap) page.messages = page.messages.slice(0, Math.max(0, page.messages.length - overlap));
    const offset = page.messages.length;
    // Older images are anchored to page indexes; existing anchors shift by the prepended count.
    const olderImages = (page.images || []).filter((image) => Number.isInteger(image.history_message_index) && image.history_message_index < offset);
    const shifted = chat.images.map((image) => Number.isInteger(image.history_message_index) ? { ...image, history_message_index: image.history_message_index + offset } : image);
    chat.images = [...olderImages, ...shifted];
    chat.messages = [...page.messages, ...chat.messages];
    chat.serverCount += offset;
    chat.hasMore = page.has_more;
    chat.loadingOlder = false;
    renderTranscript({ preserve: 'older' });
  } catch (error) {
    toast(error.message, { error: true });
  } finally {
    chat.loadingOlder = false;
    const again = $('load-earlier');
    if (again) again.textContent = 'Load earlier messages';
  }
}

// ---------- approvals ----------

function addApproval(event) {
  if (!event.request_id || chat.permissions.has(event.request_id)) return;
  const id = chat.id;
  chat.permissions.add(event.request_id);
  const card = el('div', 'approval-card');
  card.append(el('strong', '', `Allow ${event.tool_name || 'tool'}?`), el('p', '', event.description || 'JCode is asking to run a tool.'));
  const actions = el('div', 'dialog-actions');
  const deny = el('button', 'secondary', 'Deny');
  const allow = el('button', 'primary', 'Allow once');
  for (const [node, decision] of [[deny, 'deny'], [allow, 'allow']]) {
    node.type = 'button';
    node.addEventListener('click', async () => {
      allow.disabled = deny.disabled = true;
      try {
        await sessionPost(id, 'decision', { request_id: event.request_id, decision });
        card.remove();
        setActivity(decision === 'allow' ? 'tool' : 'working');
      } catch (error) { allow.disabled = deny.disabled = false; toast(error.message, { error: true }); }
    });
  }
  actions.append(deny, allow);
  card.append(actions);
  $('approvals').append(card);
}

// ---------- public API ----------

export function openChat(id) {
  if (id !== chat.id) clearImageCache();
  closeStream();
  stopPolling();
  Object.assign(chat, { id, messages: [], images: [], hasMore: false, total: null, serverCount: 0, live: null, retryDelay: 0, streamState: 'idle', loadingOlder: false, info: null, reloadQueued: false });
  chat.openKeys.clear();
  chat.permissions.clear();
  $('approvals').replaceChildren();
  const session = findSession(id);
  const status = sessionStatus(session);
  setActivity(status === 'running' ? 'working' : status === 'approval' ? 'review' : status === 'background' ? 'background' : 'idle', session?.activity_detail || '');
  const loading = el('div', 'empty-state loading-state');
  loading.append(el('div', 'loading-orb'), el('h2', '', 'Loading conversation…'));
  $('transcript').replaceChildren(loading);
  connectStream();
  if (!session) {
    sessionGet(id, 'info').then(({ session: info }) => { if (chat.id === id) { chat.info = info; renderHeader(); } }).catch(() => {});
  }
  return loadTail();
}

export function closeChat() {
  closeStream();
  stopPolling();
  chat.id = null;
  chat.live = null;
  setActivity('idle');
}

/** Show a just-sent prompt immediately while JCode accepts it. */
export function appendOptimistic(text, images = [], { queued = false } = {}) {
  if (queued) {
    const node = userBlock(text, images, 'Queued for the running turn');
    const liveTurn = $('transcript').querySelector('.live-turn');
    if (liveTurn) liveTurn.after(node); else $('transcript').append(node);
    scrollToBottom(true);
    return;
  }
  chat.messages = [...chat.messages, { role: 'user', content: text }];
  chat.images = [...chat.images, ...images.map((image) => ({ ...image, history_message_index: chat.messages.length - 1 }))];
  chat.live = null;
  ensureLive();
  setActivity('thinking');
  renderTranscript({ preserve: 'bottom' });
}

export function resumeAfterBackground() {
  if (!chat.id) return;
  if (!chat.source || chat.streamState === 'down') connectStream();
  void loadTail();
}

export function rerender() { if (chat.id) renderTranscript({ preserve: 'auto' }); }
