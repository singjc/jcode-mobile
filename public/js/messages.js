// Pure transcript model: classify bridge messages and fold the agent's
// intermediate work (thoughts, tools, notices, progress notes) into one
// collapsible "activity" block per turn so the final answer stays readable.
// No DOM access, so this file is unit-tested in Node.

const SYSTEM_USER_PATTERNS = [
  /^\s*<system-reminder>/i,
  /^\s*\*\*Background task\b/i,
  /^\s*⚠\s*File activity/i,
  /^\s*\[(?:swarm|system|background)[^\]]*\]/i,
  /^\s*DM from [\w.-]+:/i,
  /^\s*\[Attached image associated with the preceding tool result/i,
  /^\s*(?:Auto-poking|Continuing after|Resuming after)\b/i
];

/** Turn `*⁣\*\*Title\*\*⁣*` and `**Title**` status lines into plain text. */
export function parseThought(content) {
  const lines = String(content ?? '').replace(/\r\n?/g, '\n').split('\n');
  const titles = [];
  let other = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const escaped = line.match(/^\*[\u2060-\u206f]*\\\*\\\*(.*?)\\\*\\\*[\u2060-\u206f]*\*$/);
    if (escaped) { titles.push(escaped[1].trim()); continue; }
    const bold = line.match(/^(?:\*\*[^*\n]+\*\*)+$/);
    if (bold) { titles.push(...[...line.matchAll(/\*\*([^*\n]+)\*\*/g)].map((match) => match[1].trim())); continue; }
    if (line.startsWith('\\') && line.endsWith('\\')) {
      const cleaned = line.replace(/\\+/g, ' ').replace(/\s+/g, ' ').trim();
      if (cleaned) { titles.push(...cleaned.split(/\s{2,}/)); continue; }
    }
    other++;
  }
  return other === 0 && titles.length ? titles.filter(Boolean) : null;
}

function firstLine(text, max = 140) {
  const line = String(text ?? '').replace(/<\/?system-reminder>/gi, '').replace(/[*_`#>]/g, '').split('\n').map((part) => part.trim()).find(Boolean) || '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * kind: user | text | thought | tool | notice
 * `startsTurn` marks messages that wake the agent (user input, injected
 * reminders, background task results).
 */
export function classifyMessage(message) {
  const role = String(message?.role ?? '').toLowerCase();
  const content = String(message?.content ?? '');
  if (role === 'user') {
    if (SYSTEM_USER_PATTERNS.some((pattern) => pattern.test(content))) return { kind: 'notice', title: firstLine(content), content, startsTurn: true };
    return { kind: 'user', content, startsTurn: true };
  }
  if (role === 'tool' || role === 'tool_result' || role === 'tool_output') {
    const name = message?.tool?.name || 'tool';
    const detail = message?.tool?.detail || firstLine(content, 100);
    return { kind: 'tool', title: detail ? `${name} · ${detail}` : name, name, content, ...(message?.running ? { running: true } : {}) };
  }
  if (role === 'background_task') return { kind: 'notice', title: firstLine(content), content, startsTurn: true };
  if (role === 'system') return { kind: 'notice', title: firstLine(content), content };
  if (/^(thought|thinking|reasoning|analysis)$/.test(role)) return { kind: 'thought', titles: [firstLine(content, 200)], content };
  const thought = parseThought(content);
  if (thought) return { kind: 'thought', titles: thought, content: thought.join('\n') };
  if (!content.trim()) return { kind: 'skip' };
  return { kind: 'text', content, final: message?.final === true };
}

/**
 * Group a window of messages into blocks:
 *   { type: 'user', content, index }
 *   { type: 'activity', steps: [...], key }
 *   { type: 'answer', content, index }
 * The last prose message of each turn is the answer; earlier prose becomes a
 * "progress" step inside the activity block.
 */
export function groupTranscript(messages) {
  const turns = [];
  let turn = null;
  const open = () => { turn = { user: null, items: [] }; turns.push(turn); };
  messages.forEach((message, index) => {
    const item = { ...classifyMessage(message), index };
    if (item.kind === 'skip') return;
    if (item.kind === 'user') { open(); turn.user = item; return; }
    if (!turn || (item.startsTurn && (turn.items.length || turn.user))) open();
    turn.items.push(item);
    if (item.kind === 'text' && item.final) turn = null;
  });
  const blocks = [];
  for (const { user, items } of turns) {
    if (user) blocks.push({ type: 'user', content: user.content, index: user.index });
    let answerAt = -1;
    for (let i = items.length - 1; i >= 0; i--) if (items[i].kind === 'text') { answerAt = i; break; }
    const steps = items.filter((_, i) => i !== answerAt).map((item) => item.kind === 'text' ? { ...item, kind: 'progress', title: firstLine(item.content) } : item);
    if (steps.length) blocks.push({ type: 'activity', steps, key: activityKey(steps[0]) });
    if (answerAt >= 0) blocks.push({ type: 'answer', content: items[answerAt].content, index: items[answerAt].index });
  }
  return blocks;
}

function activityKey(step) {
  const text = `${step.kind}:${step.title || step.titles?.[0] || ''}:${String(step.content || '').slice(0, 120)}`;
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0;
  return `a${(hash >>> 0).toString(36)}`;
}

/** Short label for a collapsed activity block. */
export function summarizeSteps(steps) {
  const tools = steps.filter((step) => step.kind === 'tool').length;
  const thoughts = steps.filter((step) => step.kind === 'thought').length;
  const notices = steps.filter((step) => step.kind === 'notice').length;
  const parts = [];
  if (tools) parts.push(`${tools} tool${tools === 1 ? '' : 's'}`);
  if (thoughts) parts.push(`${thoughts} thought${thoughts === 1 ? '' : 's'}`);
  if (notices) parts.push(`${notices} update${notices === 1 ? '' : 's'}`);
  return parts.join(' · ') || `${steps.length} step${steps.length === 1 ? '' : 's'}`;
}

export function stepTitle(step) {
  if (step.kind === 'thought') return step.titles?.at(-1) || 'Thinking';
  return step.title || (step.kind === 'tool' ? 'Tool' : 'Update');
}
