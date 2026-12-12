import test from 'node:test';
import assert from 'node:assert/strict';
import { compactMessage, pageFromFull, pageFromPeek } from '../src/history.mjs';
import { classifyMessage, groupTranscript, parseThought, summarizeSteps } from '../public/js/messages.js';

const messages = (count) => Array.from({ length: count }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', content: `m${index}` }));

test('compactMessage truncates large text and summarizes tool input', () => {
  const tool = compactMessage({ role: 'tool', content: 'x'.repeat(20_000), tool: { id: 't1', name: 'bash', input: { command: 'ls -la\nmore', intent: 'List files' } } });
  assert.equal(tool.tool.name, 'bash');
  assert.equal(tool.tool.detail, 'List files');
  assert.ok(tool.content.length < 12_200);
  assert.match(tool.content, /more characters not shown on mobile/);
  assert.equal(compactMessage({ role: 'assistant', content: 'done', response_stats: { tokens: 1 } }).final, true);
  assert.equal(compactMessage({ role: 'assistant', content: 'hi' }).final, undefined);
});

test('pageFromFull pages backwards with relative image anchors', () => {
  const history = { messages: messages(150), images: [
    { media_type: 'image/png', data: 'AAAA', history_message_index: 145 },
    { media_type: 'image/png', data: 'BBBB', history_message_index: 20 }
  ] };
  const tail = pageFromFull(history, { limit: 60 });
  assert.equal(tail.messages.length, 60);
  assert.equal(tail.messages[0].content, 'm90');
  assert.equal(tail.has_more, true);
  assert.equal(tail.total, 150);
  assert.deepEqual(tail.images.map((image) => image.history_message_index), [55]);
  const older = pageFromFull(history, { limit: 80, before: 60 });
  assert.equal(older.messages[0].content, 'm10');
  assert.equal(older.messages.at(-1).content, 'm89');
  assert.deepEqual(older.images.map((image) => image.history_message_index), [10]);
  const oldest = pageFromFull(history, { limit: 80, before: 140 });
  assert.equal(oldest.messages.length, 10);
  assert.equal(oldest.has_more, false);
});

test('pageFromFull keeps the newest images within the page budget', () => {
  const big = 'A'.repeat(800_000);
  const page = pageFromFull({ messages: messages(10), images: [0, 1, 2].map((index) => ({ media_type: 'image/png', data: big, history_message_index: index })) });
  assert.equal(page.images.length, 1);
  assert.equal(page.images[0].history_message_index, 2);
  assert.equal(page.images_omitted, 2);
});

test('pageFromPeek windows the newest messages', () => {
  const page = pageFromPeek(messages(100), { limit: 60, before: 40 });
  assert.equal(page.messages[0].content, 'm0');
  assert.equal(page.messages.length, 60);
  assert.equal(page.has_more, true);
  assert.equal(pageFromPeek(messages(30), { limit: 60 }).has_more, false);
});

test('parseThought recognizes status-only lines', () => {
  assert.deepEqual(parseThought('**Inspecting the server**'), ['Inspecting the server']);
  assert.deepEqual(parseThought('*\u2060\\*\\*Planning\\*\\*\u2060*'), ['Planning']);
  assert.equal(parseThought('**Bold** then prose'), null);
  assert.equal(parseThought(''), null);
});

test('classifyMessage separates users, notices, tools, thoughts, and prose', () => {
  assert.equal(classifyMessage({ role: 'user', content: 'hello' }).kind, 'user');
  assert.equal(classifyMessage({ role: 'user', content: '<system-reminder>x</system-reminder>' }).kind, 'notice');
  assert.equal(classifyMessage({ role: 'background_task', content: 'done' }).kind, 'notice');
  assert.equal(classifyMessage({ role: 'tool', content: 'out', tool: { name: 'bash', detail: 'ls' } }).title, 'bash · ls');
  assert.equal(classifyMessage({ role: 'assistant', content: '**Thinking hard**' }).kind, 'thought');
  assert.equal(classifyMessage({ role: 'assistant', content: '   ' }).kind, 'skip');
  assert.equal(classifyMessage({ role: 'assistant', content: 'Answer' }).kind, 'text');
});

test('groupTranscript folds work into one activity block and keeps the final answer visible', () => {
  const blocks = groupTranscript([
    { role: 'user', content: 'Fix it' },
    { role: 'assistant', content: '**Looking around**' },
    { role: 'assistant', content: 'I will check the tests first.' },
    { role: 'tool', content: 'ok', tool: { name: 'bash', detail: 'npm test' } },
    { role: 'tool', content: 'ok', tool: { name: 'read' } },
    { role: 'assistant', content: 'Fixed the bug.' },
    { role: 'user', content: 'Thanks' },
    { role: 'assistant', content: 'You are welcome.' }
  ]);
  assert.deepEqual(blocks.map((block) => block.type), ['user', 'activity', 'answer', 'user', 'answer']);
  const activity = blocks[1];
  assert.deepEqual(activity.steps.map((step) => step.kind), ['thought', 'progress', 'tool', 'tool']);
  assert.equal(blocks[2].content, 'Fixed the bug.');
  assert.equal(blocks[2].index, 5);
  assert.equal(summarizeSteps(activity.steps), '2 tools · 1 thought');
  assert.match(activity.key, /^a[0-9a-z]+$/);
  assert.equal(groupTranscript([{ role: 'user', content: 'Fix it' }, ...[]]).length, 1);
});

test('groupTranscript starts a new turn for background results and handles windows without a user message', () => {
  const blocks = groupTranscript([
    { role: 'tool', content: 'partial', tool: { name: 'bash' } },
    { role: 'assistant', content: 'Done with part one.', final: true },
    { role: 'background_task', content: '**Background task** finished' },
    { role: 'assistant', content: 'The background job passed.' }
  ]);
  assert.deepEqual(blocks.map((block) => block.type), ['activity', 'answer', 'activity', 'answer']);
  assert.equal(blocks.at(-1).content, 'The background job passed.');
});
