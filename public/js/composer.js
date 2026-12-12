// Composer: prompt input, attachments, send/queue/stop, slash commands, session menu.
import { $, el, button, toast } from './dom.js';
import { sessionPost } from './api.js';
import { state, prefs, findSession, sessionLabel } from './state.js';
import { isBusy, turnInProgress, appendOptimistic, setActivity, loadTail, activeChat } from './chat.js';
import { ask, openModelPanel, openTodos, openFiles, openReport } from './panels.js';

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
const MAX_FILE = 8 * 1024 * 1024;
const MAX_TOTAL = 16 * 1024 * 1024;
let attachments = [];
let hooks = { openSession: async () => {}, refreshSessions: async () => {}, back: () => {} };

// ---------- commands (shared by "/" suggestions and the ⋯ menu) ----------

async function act(op, success, body) {
  const result = await sessionPost(state.active, op, body);
  if (success) toast(typeof success === 'function' ? success(result) : success);
  return result;
}

export const COMMANDS = [
  { name: 'model', icon: '◎', label: 'Model and effort', hint: 'Switch model, reasoning effort, see usage', run: () => openModelPanel() },
  { name: 'plan', icon: '☑', label: 'Plan', hint: 'Show the session todo list', run: () => openTodos() },
  { name: 'files', icon: '▤', label: 'Files', hint: 'Find and read project files', run: (arg) => openFiles(arg, 'files') },
  { name: 'search', icon: '⌕', label: 'Search text', hint: 'Search the project for text', run: (arg) => openFiles(arg, 'text') },
  { name: 'compact', icon: '⇲', label: 'Compact context', hint: 'Summarize history to free context', run: () => act('compact', (result) => result.message || 'Compaction scheduled') },
  { name: 'background', icon: '⇥', label: 'Move tool to background', hint: 'Like Alt+B in the terminal', run: () => act('background-tool', (result) => result.result?.moved ? `Moved ${result.result.toolName || 'tool'} to the background` : 'No running tool to move') },
  { name: 'stop', icon: '■', label: 'Stop turn', hint: 'Interrupt the running turn', run: () => stopTurn() },
  { name: 'unqueue', icon: '⨯', label: 'Drop queued messages', hint: 'Cancel messages waiting for the running turn', run: () => act('cancel-queued', 'Queued messages dropped') },
  { name: 'rename', icon: '✎', label: 'Rename', hint: 'Set the session title', run: (arg) => rename(arg) },
  { name: 'fork', icon: '⑂', label: 'Fork session', hint: 'Copy this conversation into a new session', run: () => fork() },
  { name: 'undo-rewind', icon: '↶', label: 'Undo rewind', hint: 'Restore history removed by the last rewind', run: () => act('rewind-undo', 'Rewind undone').then(() => loadTail({ force: true })) },
  { name: 'clear', icon: '⌫', label: 'Clear conversation', hint: 'Start fresh in this session', danger: true, run: () => clearSession() },
  { name: 'archive', icon: '⌂', label: 'Archive', hint: 'Hide from the session list (reversible)', run: () => archive() },
  { name: 'copy-id', icon: '⧉', label: 'Copy session ID', hint: 'For the terminal: jcode --resume', run: () => copyId() },
  { name: 'report', icon: '!', label: 'Report an issue', hint: 'Send redacted logs', run: () => openReport() }
];

async function stopTurn() {
  await act('cancel', 'Stop requested');
  setActivity('idle');
}
async function rename(arg) {
  const session = findSession(state.active);
  const title = arg || await ask({ title: 'Rename session', input: session ? sessionLabel(session) : '', ok: 'Rename' });
  if (!title) return;
  await act('rename', 'Renamed', { title });
  await hooks.refreshSessions();
}
async function fork() {
  const { session } = await act('fork', 'Forked into a new session');
  await hooks.refreshSessions();
  if (session?.session_id) await hooks.openSession(session.session_id);
}
async function clearSession() {
  if (!await ask({ title: 'Clear conversation?', message: 'This removes the conversation history from this session.', ok: 'Clear', danger: true })) return;
  await act('clear', 'Conversation cleared');
  await loadTail({ force: true });
}
async function archive() {
  const session = findSession(state.active);
  if (session?.archived) { await act('restore', 'Session restored'); await hooks.refreshSessions(); return; }
  if (!await ask({ title: 'Archive session?', message: 'It will be hidden from the list. Turn on "Show archived sessions" in Settings to find it again.', ok: 'Archive' })) return;
  await act('archive', 'Session archived');
  await hooks.refreshSessions();
  hooks.back();
}
async function copyId() {
  try { await navigator.clipboard.writeText(state.active); toast('Session ID copied'); }
  catch { await ask({ title: 'Session ID', message: state.active, ok: 'Done' }); }
}

export async function runCommand(command, arg = '') {
  if (!state.active) return;
  try { await command.run(arg); }
  catch (error) { toast(error.message, { error: true }); }
}

export function openCommandSheet() {
  const body = $('sheet-body');
  const session = findSession(state.active);
  $('sheet-title').textContent = session ? sessionLabel(session) : 'Session';
  body.replaceChildren(...COMMANDS.map((command) => {
    const label = command.name === 'archive' && session?.archived ? 'Restore from archive' : command.label;
    const row = button('', `sheet-row${command.danger ? ' danger-row' : ''}`, () => { $('sheet-dialog').close(); void runCommand(command); });
    row.append(el('span', 'sheet-icon', command.icon), el('span', 'sheet-text'));
    row.lastChild.append(el('strong', '', label), el('small', '', `/${command.name} · ${command.hint}`));
    return row;
  }));
  $('sheet-dialog').showModal();
}

// ---------- slash suggestions ----------

let suggestionIndex = 0;
function matchingCommands() {
  const value = $('prompt').value;
  const match = value.match(/^\/([\w-]*)$/);
  if (!match) return [];
  return COMMANDS.filter((command) => command.name.startsWith(match[1].toLowerCase()));
}

function renderSuggestions() {
  const list = $('command-suggestions');
  const matches = matchingCommands();
  list.classList.toggle('hidden', !matches.length);
  suggestionIndex = Math.min(suggestionIndex, Math.max(0, matches.length - 1));
  list.replaceChildren(...matches.map((command, index) => {
    const item = el('li', `suggestion${index === suggestionIndex ? ' active' : ''}`);
    item.setAttribute('role', 'option');
    item.append(el('strong', '', `/${command.name}`), el('span', '', command.hint));
    item.addEventListener('mousedown', (event) => event.preventDefault());
    item.addEventListener('click', () => chooseCommand(command));
    return item;
  }));
}

function chooseCommand(command) {
  $('prompt').value = '';
  resizePrompt();
  renderSuggestions();
  updateSendState();
  void runCommand(command);
}

/** "/name args" typed in full runs a known command instead of sending text. */
function parseSlash(text) {
  const match = text.match(/^\/([\w-]+)(?:\s+([\s\S]*))?$/);
  if (!match) return null;
  const command = COMMANDS.find((candidate) => candidate.name === match[1].toLowerCase());
  return command ? { command, arg: (match[2] || '').trim() } : null;
}

// ---------- attachments ----------

function renderAttachments() {
  $('attachment-list').replaceChildren(...attachments.map((file, index) => {
    const chip = el('div', 'attachment-chip');
    chip.append(el('span', '', file.name));
    const remove = button('×', 'chip-remove', () => { attachments.splice(index, 1); renderAttachments(); updateSendState(); });
    remove.setAttribute('aria-label', `Remove ${file.name}`);
    chip.append(remove);
    return chip;
  }));
}

function selectAttachments(event) {
  for (const file of event.target.files) {
    if (file.size > MAX_FILE) { toast(`${file.name} is larger than 8 MiB`, { error: true }); continue; }
    if (attachments.length >= 5) { toast('Attach up to 5 files at a time', { error: true }); break; }
    if (attachments.reduce((total, existing) => total + existing.size, 0) + file.size > MAX_TOTAL) { toast('Attachments are limited to 16 MiB per message', { error: true }); break; }
    if (!attachments.some((existing) => existing.name === file.name && existing.size === file.size)) attachments.push(file);
  }
  event.target.value = '';
  renderAttachments();
  updateSendState();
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

// ---------- prompt / send ----------

export function resizePrompt() {
  const prompt = $('prompt');
  prompt.style.height = 'auto';
  prompt.style.height = `${Math.min(prompt.scrollHeight, Math.round(window.innerHeight * 0.4))}px`;
}

export function updateSendState() {
  const hasContent = $('prompt').value.trim().length > 0 || attachments.length > 0;
  const send = $('send');
  send.disabled = !state.active || !hasContent;
  const queue = turnInProgress() && hasContent && !parseSlash($('prompt').value.trim());
  send.classList.toggle('queue', queue);
  send.title = queue ? 'Queue for the running turn' : 'Send';
  send.setAttribute('aria-label', send.title);
  $('prompt').placeholder = turnInProgress() ? 'Queue a message for JCode' : 'Message JCode';
}

export function insertText(text) {
  const prompt = $('prompt');
  const start = prompt.selectionStart ?? prompt.value.length;
  prompt.value = `${prompt.value.slice(0, start)}${text}${prompt.value.slice(prompt.selectionEnd ?? start)}`;
  prompt.focus();
  resizePrompt();
  updateSendState();
}

async function submit() {
  const id = state.active;
  if (!id) return;
  const text = $('prompt').value.trim();
  const slash = parseSlash(text);
  if (slash && !attachments.length) {
    $('prompt').value = '';
    resizePrompt(); renderSuggestions(); updateSendState();
    await runCommand(slash.command, slash.arg);
    return;
  }
  if (!text && !attachments.length) return;
  let files;
  try { files = await Promise.all(attachments.map(readAttachment)); }
  catch (error) { toast(error.message, { error: true }); return; }
  const queued = turnInProgress();
  const display = [text, ...files.filter((file) => !IMAGE_TYPES.has(file.type)).map((file) => `📎 ${file.name}`)].filter(Boolean).join('\n');
  const images = files.filter((file) => IMAGE_TYPES.has(file.type)).map((file) => ({ media_type: file.type, data: file.data, label: file.name }));
  $('prompt').value = '';
  attachments = [];
  renderAttachments();
  resizePrompt();
  updateSendState();
  appendOptimistic(display, images, { queued });
  try {
    await sessionPost(id, queued ? 'interrupt' : 'send', { prompt: text, attachments: files });
    if (queued) toast('Queued for the running turn');
  } catch (error) {
    toast(error.status >= 500 ? 'Send result unknown. Check the conversation before retrying.' : error.message, { error: true });
    if (activeChat() === id && !$('prompt').value) { $('prompt').value = text; resizePrompt(); updateSendState(); }
    if (!queued) setActivity('idle');
  }
}

export function setComposerEnabled(enabled) {
  for (const id of ['prompt', 'file-upload', 'command-button', 'model-trigger', 'session-menu']) $(id).disabled = !enabled;
  if (!enabled) { attachments = []; renderAttachments(); $('prompt').value = ''; resizePrompt(); }
  updateSendState();
}

export function applyEnterPreference() {
  $('prompt').enterKeyHint = prefs.enterSends ? 'send' : 'enter';
}

export function initComposer(options) {
  hooks = { ...hooks, ...options };
  applyEnterPreference();
  const prompt = $('prompt');
  $('composer').addEventListener('submit', (event) => { event.preventDefault(); void submit(); });
  $('file-upload').addEventListener('change', selectAttachments);
  prompt.addEventListener('input', () => { resizePrompt(); suggestionIndex = 0; renderSuggestions(); updateSendState(); });
  prompt.addEventListener('keydown', (event) => {
    const matches = matchingCommands();
    if (matches.length && ['ArrowDown', 'ArrowUp', 'Tab', 'Enter', 'Escape'].includes(event.key)) {
      if (event.key === 'Escape') { $('command-suggestions').classList.add('hidden'); return; }
      if (event.key === 'Enter' && !prefs.enterSends && !event.ctrlKey && !event.metaKey) return; // newline on phones
      event.preventDefault();
      if (event.key === 'ArrowDown') suggestionIndex = (suggestionIndex + 1) % matches.length;
      else if (event.key === 'ArrowUp') suggestionIndex = (suggestionIndex - 1 + matches.length) % matches.length;
      else { chooseCommand(matches[suggestionIndex]); return; }
      renderSuggestions();
      return;
    }
    if (event.key !== 'Enter' || event.isComposing || event.shiftKey) return;
    // Ctrl/Cmd+Enter always sends; plain Enter only sends when the preference is on.
    if (prefs.enterSends || event.ctrlKey || event.metaKey) { event.preventDefault(); void submit(); }
  });
  $('stop').addEventListener('click', () => void runCommand(COMMANDS.find((command) => command.name === 'stop')));
  $('command-button').addEventListener('click', openCommandSheet);
  $('session-menu').addEventListener('click', openCommandSheet);
  $('model-trigger').addEventListener('click', () => void openModelPanel());
  document.addEventListener('activity-changed', updateSendState);
}
