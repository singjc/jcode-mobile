import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { convertJournalMessages, readJournal } from '../src/journal.mjs';
import { pageFromPeek } from '../src/history.mjs';

const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const toolResult = (id, content) => ({ type: 'tool_result', tool_use_id: id, content });

test('convertJournalMessages maps provider blocks to bridge messages', () => {
  const messages = convertJournalMessages([
    { role: 'user', content: [{ type: 'text', text: 'Is scoring parallel?' }] },
    { role: 'assistant', content: [{ type: 'anthropic_thinking', thinking: 'hmm' }, { type: 'text', text: 'Checking.' }, toolUse('t1', 'bash', { command: 'nproc', intent: 'Count cores' })] },
    { role: 'user', content: [toolResult('t1', [{ type: 'text', text: '16' }])] },
    { role: 'assistant', content: [{ type: 'text', text: 'Mostly yes.' }] },
    { role: 'assistant', content: [toolUse('t2', 'bg', { action: 'wait' })] }
  ]);
  assert.deepEqual(messages.map((message) => message.role), ['user', 'assistant', 'tool', 'assistant', 'tool']);
  assert.equal(messages[2].content, '16');
  assert.equal(messages[2].tool.name, 'bash');
  assert.equal(messages[2].running, undefined);
  assert.equal(messages[4].running, true);
  assert.ok(!JSON.stringify(messages).includes('hmm'));
});

test('readJournal reports a live turn only when the owning process is alive', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jcode-journal-'));
  try {
    const id = 'session_test_1';
    const entries = [
      { meta: { status: 'Active', last_pid: process.pid }, append_messages: [{ role: 'user', content: 'go' }] },
      { meta: { status: 'Active', last_pid: process.pid }, append_messages: [{ role: 'assistant', content: [toolUse('t1', 'bash', {})] }] }
    ];
    await fs.writeFile(path.join(dir, `${id}.journal.jsonl`), entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n{"partial":');
    const live = await readJournal(id, { dir });
    assert.equal(live.messages.length, 2);
    assert.equal(live.working, true);
    assert.equal(live.detail, 'Running bash');

    entries[1].meta.last_pid = 2 ** 22 + 12345; // not a running process
    await fs.writeFile(path.join(dir, `${id}.journal.jsonl`), entries.map((entry) => JSON.stringify(entry)).join('\n'));
    assert.equal((await readJournal(id, { dir })).working, false);
    assert.equal(await readJournal('session_missing', { dir }), null);
    assert.equal(await readJournal('../etc/passwd', { dir }), null);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('pageFromPeek appends journal messages after the snapshot', () => {
  const snapshot = Array.from({ length: 5 }, (_, index) => ({ role: 'assistant', content: `s${index}` }));
  const journal = [{ role: 'user', content: 'j0' }, { role: 'assistant', content: 'j1' }];
  const page = pageFromPeek(snapshot, { limit: 3 }, journal);
  assert.deepEqual(page.messages.map((message) => message.content), ['s4', 'j0', 'j1']);
  assert.equal(page.has_more, true);
  const older = pageFromPeek(snapshot, { limit: 3, before: 3 }, journal);
  assert.deepEqual(older.messages.map((message) => message.content), ['s1', 's2', 's3']);
});

test('images anchor to the tool that produced them or to the user who sent them', async () => {
  const { convertMessages } = await import('../src/journal.mjs');
  const { pageFromFull, findHistoryImage } = await import('../src/history.mjs');
  const png = { type: 'image', media_type: 'image/png', data: 'AAAA' };
  const snapshot = convertMessages([
    { role: 'assistant', content: [toolUse('t1', 'read', { file_path: '/tmp/shot.png' })] }
  ]);
  assert.equal(snapshot.messages[0].running, true);
  // The result arrives in the journal, after the snapshot was written.
  const history = convertMessages([
    { role: 'user', content: [toolResult('t1', 'Image: /tmp/shot.png'), png, { type: 'text', text: '[Attached image associated with the preceding tool result: /tmp/shot.png]' }] },
    { role: 'user', content: [{ ...png, data: 'BBBB' }, { type: 'text', text: 'Look at this' }] },
    { role: 'user', content: [{ ...png, data: 'CCCC' }] }
  ], snapshot);
  assert.equal(snapshot.messages[0].running, true, 'seed is not mutated');
  assert.deepEqual(history.messages.map((message) => message.role), ['tool', 'user', 'user']);
  assert.equal(history.messages[0].running, undefined);
  assert.equal(history.messages[0].content, 'Image: /tmp/shot.png');
  assert.deepEqual(history.images.map((image) => [image.history_message_index, image.data]), [[0, 'AAAA'], [1, 'BBBB'], [2, 'CCCC']]);

  const page = pageFromFull(history, { limit: 2, imageRefs: true });
  assert.deepEqual(page.images.map((image) => [image.history_message_index, image.ref.m, image.ref.k, image.data]), [[0, 1, 0, undefined], [1, 2, 0, undefined]]);
  assert.equal(findHistoryImage(history, 1, 0).data, 'BBBB');
  assert.equal(findHistoryImage(history, 1, 1), null);
});
