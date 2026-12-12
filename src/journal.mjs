// Read JCode's own session files. Each session has a snapshot (<id>.json,
// rewritten now and then) and a journal (<id>.journal.jsonl) of messages
// appended since. Reading them directly is much cheaper than asking the
// bridge, and it does not attach to (and so reopen) the session. It also
// sees what the bridge's peek misses: the journal and inline images.
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;
const MAX_JOURNAL_BYTES = 32 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
const ATTACHED_IMAGE_NOTE = /^\[Attached image associated with the preceding tool result[^\]]*\]$/;

export function sessionsDir() {
  return path.join(process.env.JCODE_HOME || path.join(os.homedir(), '.jcode'), 'sessions');
}
const filePath = (dir, id, suffix) => ID_PATTERN.test(id) ? path.join(dir, `${id}${suffix}`) : null;

function blockText(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return value == null ? '' : JSON.stringify(value);
  return value.map((part) => typeof part === 'string' ? part : (part?.text ?? '')).filter((part) => typeof part === 'string' && part).join('\n');
}

function imageOf(block) {
  const media = String(block?.media_type ?? block?.source?.media_type ?? '').toLowerCase();
  const data = block?.data ?? block?.source?.data;
  return IMAGE_TYPES.has(media) && typeof data === 'string' && data ? { media_type: media, data } : null;
}

const roleOf = (message) => {
  const display = message?.display_role;
  if (display === 'background_task') return 'background_task';
  if (display === 'system' || display === 'file_activity') return 'system';
  return message?.role === 'assistant' ? 'assistant' : message?.role === 'user' ? 'user' : null;
};

/**
 * Convert stored messages (content blocks) to the bridge history shape:
 * `{ messages: [{ role, content, tool?, running? }], images: [{ media_type, data, history_message_index }] }`.
 * Images a tool produced are anchored to that tool's message; images the user
 * sent are anchored to the user's message.
 */
export function convertMessages(raw, seed = null) {
  // `seed` is an earlier conversion (the snapshot) that `raw` continues; it is not mutated.
  const messages = seed ? [...seed.messages] : [];
  const images = seed ? [...seed.images] : [];
  const pending = new Map(); // tool_use id -> index of the message awaiting its result
  messages.forEach((message, index) => { if (message.running && message.tool?.id) pending.set(message.tool.id, index); });
  for (const message of raw) {
    const role = roleOf(message);
    if (!role) continue;
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : Array.isArray(message.content) ? message.content : [];
    const text = [];
    let messageImages = [];
    let lastTool = null;
    const flushText = () => {
      const content = text.join('\n').trim();
      text.length = 0;
      if (!content && !messageImages.length) return;
      messages.push({ role, content });
      for (const image of messageImages) images.push({ ...image, history_message_index: messages.length - 1 });
      messageImages = [];
    };
    for (const block of blocks) {
      const type = block?.type;
      if (type === 'text' || type === 'output_text' || type === 'input_text') {
        const value = String(block.text ?? '');
        if (!(lastTool && ATTACHED_IMAGE_NOTE.test(value.trim()))) text.push(value);
      } else if (type === 'image') {
        const image = imageOf(block);
        if (!image) continue;
        if (lastTool) images.push({ ...image, history_message_index: lastTool.index });
        else messageImages.push(image);
      } else if (type === 'tool_use' || type === 'function_call') {
        flushText();
        let input = block.input ?? block.arguments ?? {};
        if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = { command: input }; } }
        const id = block.id ?? block.call_id;
        messages.push({ role: 'tool', content: '', tool: { id, name: String(block.name ?? 'tool'), input }, running: true });
        if (id) pending.set(id, messages.length - 1);
      } else if (type === 'tool_result' || type === 'function_call_output') {
        flushText();
        const id = block.tool_use_id ?? block.call_id;
        const content = blockText(block.content ?? block.output);
        const index = id ? pending.get(id) : undefined;
        if (index !== undefined) {
          const { running, ...done } = messages[index];
          messages[index] = { ...done, content };
          pending.delete(id);
          lastTool = { index };
        } else {
          messages.push({ role: 'tool', content, tool: { id, name: 'tool' } });
          lastTool = { index: messages.length - 1 };
        }
        // Images can also be nested inside the result.
        if (Array.isArray(block.content)) for (const part of block.content) { const image = part?.type === 'image' && imageOf(part); if (image) images.push({ ...image, history_message_index: lastTool.index }); }
      }
      // Reasoning, provider-native, and tool-reference blocks are not shown.
    }
    flushText();
  }
  return { messages, images };
}

/** Back-compat helper used by tests: messages only. */
export const convertJournalMessages = (raw) => convertMessages(raw).messages;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/**
 * Messages appended since the last snapshot, plus a live-activity guess:
 * the owning process is alive and the transcript ends mid-turn (a tool is
 * running, or a tool result or prompt is waiting for the model).
 */
export async function readJournal(id, { dir = sessionsDir(), seed = null } = {}) {
  const file = filePath(dir, id, '.journal.jsonl');
  if (!file) return null;
  let stat;
  try { stat = await fsp.stat(file); } catch { return null; }
  if (!stat.isFile() || stat.size > MAX_JOURNAL_BYTES) return null;
  const raw = [];
  let meta = null;
  for (const line of (await fsp.readFile(file, 'utf8')).split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; } // the last line may be mid-write
    if (entry?.meta) meta = entry.meta;
    if (Array.isArray(entry?.append_messages)) raw.push(...entry.append_messages);
  }
  const { messages, images } = convertMessages(raw, seed);
  const last = messages.at(-1);
  const midTurn = !!last && (last.running || last.role === 'tool' || last.role === 'user');
  const working = midTurn && /^active$/i.test(String(meta?.status ?? '')) && pidAlive(meta?.last_pid);
  const runningTool = [...messages].reverse().find((message) => message.running);
  return {
    messages,
    images,
    modifiedAt: stat.mtimeMs,
    working,
    detail: working ? (runningTool ? `Running ${runningTool.tool.name}` : 'Thinking') : ''
  };
}

/** Parse the snapshot. Callers bound the size: parsing needs several times the file size in memory. */
export async function readSnapshot(id, { dir = sessionsDir(), maxBytes } = {}) {
  const file = filePath(dir, id, '.json');
  if (!file) return null;
  let stat;
  try { stat = await fsp.stat(file); } catch { return null; }
  if (!stat.isFile() || (maxBytes && stat.size > maxBytes)) return null;
  const parsed = JSON.parse(await fsp.readFile(file, 'utf8'));
  if (!Array.isArray(parsed?.messages)) return null;
  return { ...convertMessages(parsed.messages), key: `${stat.mtimeMs}:${stat.size}` };
}

export async function snapshotKey(id, { dir = sessionsDir() } = {}) {
  const file = filePath(dir, id, '.json');
  if (!file) return null;
  try { const stat = await fsp.stat(file); return `${stat.mtimeMs}:${stat.size}`; } catch { return null; }
}
