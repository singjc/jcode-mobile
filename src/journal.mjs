// JCode writes a full session snapshot (<id>.json) occasionally and appends
// every new message to <id>.journal.jsonl in between. The bridge's
// peek_session reads only the snapshot, so for large live sessions the newest
// messages (often the whole current turn) live only in the journal. This
// module reads that journal and converts its provider-format messages into
// the bridge's history shape.
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/;
const MAX_JOURNAL_BYTES = 32 * 1024 * 1024;

export function sessionsDir() {
  return path.join(process.env.JCODE_HOME || path.join(os.homedir(), '.jcode'), 'sessions');
}

function blockText(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return value == null ? '' : JSON.stringify(value);
  return value.map((part) => typeof part === 'string' ? part : (part?.text ?? part?.content ?? '')).filter((part) => typeof part === 'string').join('\n');
}

/** Convert raw journal messages (Anthropic/OpenAI content blocks) to `{ role, content, tool? }`. */
export function convertJournalMessages(raw) {
  const out = [];
  const pending = new Map(); // tool_use id -> placeholder message
  for (const message of raw) {
    const role = message?.role === 'assistant' ? 'assistant' : message?.role === 'user' ? 'user' : null;
    if (!role) continue;
    const blocks = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : Array.isArray(message.content) ? message.content : [];
    const text = [];
    const flushText = () => {
      const content = text.join('\n').trim();
      text.length = 0;
      if (content) out.push({ role, content });
    };
    for (const block of blocks) {
      const type = block?.type;
      if (type === 'text' || type === 'output_text' || type === 'input_text') text.push(String(block.text ?? ''));
      else if (type === 'tool_use' || type === 'function_call') {
        flushText();
        let input = block.input ?? block.arguments ?? {};
        if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = { command: input }; } }
        const id = block.id ?? block.call_id;
        const placeholder = { role: 'tool', content: '', tool: { id, name: String(block.name ?? 'tool'), input }, running: true };
        out.push(placeholder);
        if (id) pending.set(id, placeholder);
      } else if (type === 'tool_result' || type === 'function_call_output') {
        flushText();
        const id = block.tool_use_id ?? block.call_id;
        const content = blockText(block.content ?? block.output);
        const placeholder = id && pending.get(id);
        if (placeholder) { placeholder.content = content; delete placeholder.running; pending.delete(id); }
        else out.push({ role: 'tool', content, tool: { id, name: 'tool' } });
      }
      // Thinking/reasoning blocks are not part of the bridge history either.
    }
    flushText();
  }
  return out;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

/**
 * Messages appended since the last snapshot, plus a live-activity guess:
 * the owning process is alive and the transcript ends mid-turn (a tool is
 * running, or a tool result or prompt is waiting for the model).
 */
export async function readJournal(id, { dir = sessionsDir() } = {}) {
  if (!ID_PATTERN.test(id)) return null;
  const file = path.join(dir, `${id}.journal.jsonl`);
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
  const messages = convertJournalMessages(raw);
  const last = messages.at(-1);
  const midTurn = !!last && (last.running || last.role === 'tool' || last.role === 'user');
  const working = midTurn && /^active$/i.test(String(meta?.status ?? '')) && pidAlive(meta?.last_pid);
  const runningTool = [...messages].reverse().find((message) => message.running);
  return {
    messages,
    modifiedAt: stat.mtimeMs,
    working,
    detail: working ? (runningTool ? `Running ${runningTool.tool.name}` : 'Thinking') : ''
  };
}
