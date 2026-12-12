import { test } from 'node:test';
import assert from 'node:assert/strict';
import { JcodeAdapter } from '../src/jcode.mjs';

test('connects to existing daemon and never launches an isolated SDK engine', async () => {
  const calls = [];
  const readClient = {
    listSessions: async (options) => { calls.push(['listSessions', options]); return [{ session_id: 'abc' }]; },
    peekSession: async (id, limit) => { calls.push(['peekSession', id, limit]); return [{ role: 'assistant', content: 'hello' }]; },
  };
  const operationClient = {
    attachSession: async (id) => { calls.push(['attachSession', id]); return { session_id: id }; },
    sendMessage: async (id, content) => { calls.push(['sendMessage', id, content]); },
    detachSession: async (id) => { calls.push(['detachSession', id]); },
    cancel: async (id) => { calls.push(['cancel', id]); },
    close: async () => { calls.push(['close']); }
  };
  let connections = 0;
  const adapter = new JcodeAdapter({ connect: async () => { connections++; return connections === 1 ? readClient : operationClient; } });
  assert.equal((await adapter.list())[0].session_id, 'abc');
  assert.equal((await adapter.history('abc', 9))[0].content, 'hello');
  await adapter.send('abc', 'continue'); await adapter.cancel('abc');
  assert.equal(connections, 3);
  assert.deepEqual(calls, [
    ['listSessions', { limit: 2000 }], ['peekSession', 'abc', 9],
    ['attachSession', 'abc'], ['sendMessage', 'abc', 'continue'], ['detachSession', 'abc'], ['close'],
    ['attachSession', 'abc'], ['cancel', 'abc'], ['detachSession', 'abc'], ['close']
  ]);
});

test('sends image attachments and retrieves rendered history images', async () => {
  const calls = [];
  const client = {
    attachSession: async (id) => calls.push(['attachSession', id]),
    getHistoryWithImages: async (id) => ({ messages: [{ role: 'user', content: 'look' }], images: [{ media_type: 'image/png', data: 'aGk=', history_message_index: 0 }] }),
    sendMessage: async (id, content, images) => calls.push(['sendMessage', id, content, images]),
    detachSession: async (id) => calls.push(['detachSession', id]),
    close: async () => calls.push(['close'])
  };
  const adapter = new JcodeAdapter({ connect: async () => client });
  assert.deepEqual(await adapter.historyWithImages('img-1'), { messages: [{ role: 'user', content: 'look' }], images: [{ media_type: 'image/png', data: 'aGk=', history_message_index: 0 }] });
  await adapter.send('img-1', 'inspect', [['image/png', 'aGk=']]);
  assert.deepEqual(calls, [
    ['attachSession', 'img-1'], ['detachSession', 'img-1'], ['close'],
    ['attachSession', 'img-1'], ['sendMessage', 'img-1', 'inspect', [['image/png', 'aGk=']]], ['detachSession', 'img-1'], ['close']
  ]);
});

test('falls back to unattached history and a truthful stream state for live sessions', async () => {
  const calls = [];
  const shareError = Object.assign(new Error("Session 'live-1' is already live but could not be shared safely with this connection."), { code: 'unknown_session' });
  const readClient = {
    peekSession: async (id, limit) => { calls.push(['peekSession', id, limit]); return [{ role: 'user', content: 'live transcript' }]; },
    close: async () => calls.push(['read-close'])
  };
  const attachClient = {
    events: () => ({ [Symbol.asyncIterator]() { return this; }, next: async () => ({ done: true }), return: async () => ({ done: true }) }),
    attachSession: async () => { throw shareError; },
    close: async () => calls.push(['attach-close'])
  };
  let connections = 0;
  const adapter = new JcodeAdapter({ connect: async () => { connections++; return connections === 2 ? readClient : attachClient; } });
  assert.deepEqual(await adapter.historyWithImages('live-1', 7), { messages: [{ role: 'user', content: 'live transcript' }], images: [] });
  assert.deepEqual(calls, [['attach-close'], ['peekSession', 'live-1', 7]]);

  const events = [];
  const release = await adapter.listen('live-1', (event) => events.push(event));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events[0].ev, 'stream_unavailable');
  release();
  await adapter.watching.get('live-1')?.stopping;
});

test('reconnects after a cached bridge client closes unexpectedly', async () => {
  let connections = 0;
  const broken = {
    listSessions: async () => { throw new Error('socket closed'); },
    close: async () => {}
  };
  const healthy = { listSessions: async () => [{ session_id: 'reconnected' }] };
  const adapter = new JcodeAdapter({ connect: async () => { connections++; return connections === 1 ? broken : healthy; } });
  await assert.rejects(adapter.list(), /socket closed/);
  assert.deepEqual(await adapter.list(), [{ session_id: 'reconnected' }]);
  assert.equal(connections, 2);
});

test('reports runtime model metadata and counts observed token usage once', async () => {
  const calls = [];
  const client = {
    attachSession: async (id) => calls.push(['attach', id]),
    detachSession: async (id) => calls.push(['detach', id]),
    getRuntimeInfo: async () => ({ provider: 'openai', model: 'gpt-test', routes: [
      { provider: 'openai', model: 'gpt-test', api_method: 'responses', available: true, detail: '', usage: { count: 7, selection_count: 9 } },
      { provider: 'other', model: 'other-test', api_method: 'chat', available: false, detail: '' }
    ]}),
    close: async () => calls.push(['close'])
  };
  const adapter = new JcodeAdapter({ connect: async () => client });
  adapter.activityWatchers.set('s-1', { stream: null });
  adapter.observe({ ev: 'token_usage', session_id: 's-1', input: 100, output: 20, cache_read_input: 5 }, 'global');
  adapter.observe({ ev: 'token_usage', session_id: 's-1', input: 100, output: 20, cache_read_input: 5 }, 'session');
  const runtime = await adapter.runtime('s-1');
  assert.deepEqual(runtime, {
    available: true,
    provider: 'openai',
    model: 'gpt-test',
    available_routes: 1,
    route_count: 2,
    tracked_turns: 7,
    selected_turns: 9,
    token_usage: { input: 100, output: 20, cache_read_input: 5, cache_creation_input: 0, turns: 1, observed_at: runtime.token_usage.observed_at },
    reasoning_effort: null,
    limits: null,
    limits_note: 'The installed JCode bridge does not report provider limit values.'
  });
  assert.deepEqual(calls, [['attach', 's-1'], ['detach', 's-1'], ['close']]);
});

test('lists and changes session model and reasoning effort through compatible SDK methods', async () => {
  const calls = [];
  const client = {
    attachSession: async (id) => calls.push(['attach', id]),
    listModels: async () => ({ models: ['openai/gpt-test', 'anthropic/claude-test'], current: 'openai/gpt-test' }),
    getRuntimeInfo: async () => ({ provider: 'openai', model: 'openai/gpt-test', routes: [
      { provider: 'openai', model: 'openai/gpt-test', available: true },
      { provider: 'anthropic', model: 'anthropic/claude-test', available: true }
    ]}),
    setModel: async (id, model) => calls.push(['setModel', id, model]),
    setReasoningEffort: async (id, effort) => calls.push(['setEffort', id, effort]),
    detachSession: async (id) => calls.push(['detach', id]),
    close: async () => calls.push(['close'])
  };
  const adapter = new JcodeAdapter({ connect: async () => client });
  assert.deepEqual(await adapter.settings('s-1'), {
    available: true,
    models: [
      { id: 'openai/gpt-test', provider: 'openai', available: true },
      { id: 'anthropic/claude-test', provider: 'anthropic', available: true }
    ],
    current_model: 'openai/gpt-test',
    current_provider: 'openai',
    current_effort: null,
    effort_options: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    supports_model: true,
    supports_effort: true
  });
  await adapter.setModel('s-1', 'anthropic/claude-test');
  await adapter.setEffort('s-1', 'high');
  assert.deepEqual(calls, [
    ['attach', 's-1'], ['detach', 's-1'], ['close'],
    ['attach', 's-1'], ['setModel', 's-1', 'anthropic/claude-test'], ['detach', 's-1'], ['close'],
    ['attach', 's-1'], ['setEffort', 's-1', 'high'], ['detach', 's-1'], ['close']
  ]);
});

test('retains multiple provider account labels reported by the bridge', async () => {
  const client = {
    attachSession: async () => {},
    listModels: async () => ({ models: ['openai/gpt-test'], current: 'openai/gpt-test' }),
    getRuntimeInfo: async () => ({ provider: 'OpenAI', model: 'openai/gpt-test', routes: [
      { provider: 'OpenAI', model: 'openai/gpt-test', api_method: 'openai-oauth@openai-fox', available: true }
    ] }),
    detachSession: async () => {},
    close: async () => {}
  };
  const adapter = new JcodeAdapter({ connect: async () => client });
  adapter.observe({ ev: 'model_info', session_id: 's-1', provider: 'OpenAI', model: 'openai/gpt-test', account_label: 'openai-otter', provider_oauth_email: 'otter@example.test' });
  adapter.observe({ ev: 'runtime_info', session_id: 's-2', provider: 'OpenAI', model: 'openai/gpt-test', account_label: 'openai-fox', provider_oauth_email: 'fox@example.test' });
  const settings = await adapter.settings('s-1');
  assert.equal(settings.current_account, 'openai-otter');
  assert.deepEqual(settings.accounts, [
    { provider: 'OpenAI', label: 'openai-fox', email: 'fox@example.test' },
    { provider: 'OpenAI', label: 'openai-otter', email: 'otter@example.test' }
  ]);
  assert.equal(settings.current_account_email, 'otter@example.test');
  assert.equal((await adapter.runtime('s-1')).account_label, 'openai-otter');
});

test('distinguishes attached user sessions from agent activity, without guessing', async () => {
  const sessions = [
    { session_id: 'open-1', title: 'active terminal', status: 'idle', user_connected: true },
    { session_id: 'saved-1', title: 'historical', status: 'idle', user_connected: false },
    { session_id: 'legacy-1', title: 'older daemon', status: 'idle' }
  ];
  const adapter = new JcodeAdapter({ connect: async () => ({ listSessions: async () => sessions }) });
  const before = await adapter.listWithActivity();
  assert.equal(before[0].user_connected, true);
  assert.equal(before[0].status, 'idle');
  assert.equal(Object.hasOwn(before[2], 'user_connected'), false);
  adapter.observe({ ev: 'session_status', session_id: 'open-1', status: 'running' });
  const running = await adapter.listWithActivity();
  assert.equal(running[0].live_status, 'running');
  assert.equal(running[0].user_connected, true);
  adapter.observe({ ev: 'permission_request', session_id: 'open-1', description: 'Approve running tests' });
  const review = await adapter.listWithActivity();
  assert.equal(review[0].live_status, 'approval');
  assert.equal(review[0].activity_detail, 'Waiting for permission: Approve running tests');
  adapter.observe({ ev: 'turn_done', session_id: 'open-1' });
  assert.equal((await adapter.listWithActivity())[0].live_status, 'idle');
});

test('notifies registered event listeners without changing activity handling', async () => {
  const adapter = new JcodeAdapter({ connect: async () => ({ listSessions: async () => [] }) });
  const received = [];
  const release = adapter.onEvent((event) => received.push(event.ev));
  adapter.observe({ ev: 'permission_request', session_id: 's-1' });
  assert.deepEqual(received, ['permission_request']);
  release();
  adapter.observe({ ev: 'turn_done', session_id: 's-1' });
  assert.deepEqual(received, ['permission_request']);
  await adapter.close();
});

test('keeps a session in Background state until every background task completes', async () => {
  const sessions = [{ session_id: 'background-1', status: 'idle', user_connected: true }];
  const adapter = new JcodeAdapter({ connect: async () => ({ listSessions: async () => sessions }) });
  await adapter.listWithActivity();
  adapter.observe({ ev: 'background_progress', session_id: 'background-1', task_id: 'task-1', label: 'Tests', summary: 'Running tests', percent: 42 });
  adapter.observe({ ev: 'session_status', session_id: 'background-1', status: 'idle' });
  adapter.observe({ ev: 'turn_done', session_id: 'background-1' });
  const background = (await adapter.listWithActivity())[0];
  assert.equal(background.live_status, 'background');
  assert.equal(background.activity_detail, 'Waiting for: Tests: Running tests: 42%');
  adapter.observe({ ev: 'background_progress', session_id: 'background-1', task_id: 'task-1', label: 'Tests', summary: 'Tests complete', percent: 100, done: true });
  assert.equal((await adapter.listWithActivity())[0].live_status, 'idle');
});

test('uses persisted swarm activity when discovery emits attachment status', async () => {
  const sessions = [
    { session_id: 'swarm-background', status: 'idle', swarm_status: 'running' },
    { session_id: 'swarm-active', status: 'running', swarm_status: 'running' },
    { session_id: 'swarm-ready', status: 'idle', swarm_status: 'ready' }
  ];
  const adapter = new JcodeAdapter({ connect: async () => ({ listSessions: async () => sessions }) });
  await adapter.listWithActivity();
  adapter.observe({ ev: 'session_status', session_id: 'swarm-background', status: 'attached' }, 'global');
  adapter.observe({ ev: 'session_status', session_id: 'swarm-active', status: 'attached' }, 'global');
  adapter.observe({ ev: 'session_status', session_id: 'swarm-ready', status: 'attached' }, 'global');
  const listed = await adapter.listWithActivity();
  assert.equal(listed.find((s) => s.session_id === 'swarm-background').live_status, 'background');
  assert.equal(listed.find((s) => s.session_id === 'swarm-background').activity_detail, 'Background work is active; the bridge did not report a task name.');
  assert.equal(listed.find((s) => s.session_id === 'swarm-background').activity_source, 'session');
  assert.equal(listed.find((s) => s.session_id === 'swarm-active').live_status, 'running');
  assert.equal(listed.find((s) => s.session_id === 'swarm-ready').live_status, 'idle');
});

function fakeDaemon(sessions) {
  const attached = [];
  const detached = [];
  const streams = new Map();
  const makeStream = (id) => {
    let push;
    let stopped = false;
    const queue = [];
    const stream = {
      emit(value) { if (push) { const p = push; push = null; p({ done: false, value }); } else queue.push(value); },
      fail(error) { stream.error = error; push?.(Promise.reject(error)); },
      next() {
        if (stream.error) return Promise.reject(stream.error);
        if (queue.length) return Promise.resolve({ done: false, value: queue.shift() });
        return stopped ? Promise.resolve({ done: true }) : new Promise((resolve) => { push = resolve; });
      },
      return() { stopped = true; push?.({ done: true }); return Promise.resolve({ done: true }); },
      [Symbol.asyncIterator]() { return this; }
    };
    streams.set(id, stream);
    return stream;
  };
  const connect = async () => ({
    listSessions: async () => sessions.map((session) => ({ ...session, user_connected: attached.includes(session.session_id) || session.user_connected })),
    events: (id) => makeStream(id),
    // What the SDK's globalEvents does: attach every listed session. The adapter must not use it.
    globalEvents: () => { for (const s of sessions) attached.push(s.session_id); return makeStream('*'); },
    attachSession: async (id) => { attached.push(id); },
    detachSession: async (id) => { detached.push(id); attached.splice(attached.indexOf(id), 1); },
    close: async () => {}
  });
  return { attached, detached, streams, connect };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('observes activity for live sessions that are not open in the mobile UI', async () => {
  const sessions = [
    { session_id: 'desktop-1', status: 'idle', user_connected: true },
    { session_id: 'worker-1', status: 'running', user_connected: false },
    { session_id: 'saved-1', status: 'idle', user_connected: false }
  ];
  const daemon = fakeDaemon(sessions);
  const adapter = new JcodeAdapter({ connect: daemon.connect });

  await adapter.listWithActivity();
  await tick(); await tick();
  assert.deepEqual([...daemon.attached].sort(), ['desktop-1', 'worker-1']);
  daemon.streams.get('worker-1').emit({ ev: 'session_status', session_id: 'worker-1', status: 'running' });
  await tick();
  const discovered = await adapter.listWithActivity();
  assert.equal(discovered.find((s) => s.session_id === 'worker-1').live_status, 'running');
  assert.equal(discovered.find((s) => s.session_id === 'worker-1').user_connected, false, 'our own attachment is not a desktop user');
  assert.equal(discovered.find((s) => s.session_id === 'desktop-1').user_connected, true);
  await adapter.close();
  assert.deepEqual(daemon.attached, []);
});

test('never attaches idle, closed or archived sessions (no bulk resume of old workers)', async () => {
  const sessions = [];
  for (let i = 0; i < 600; i++) sessions.push({ session_id: `worker-${i}`, status: i % 2 ? 'closed' : 'idle', swarm_status: 'completed', user_connected: false });
  sessions.push({ session_id: 'archived-live', status: 'running', archived: true, user_connected: false });
  const daemon = fakeDaemon(sessions);
  const adapter = new JcodeAdapter({ connect: daemon.connect });
  await adapter.listWithActivity();
  await adapter.listWithActivity();
  await tick(); await tick();
  assert.equal(daemon.attached.length, 0);
  await adapter.close();
});

test('caps live watchers and staggers new attachments', async () => {
  const sessions = [];
  for (let i = 0; i < 40; i++) sessions.push({ session_id: `live-${i}`, status: 'running', user_connected: false });
  const daemon = fakeDaemon(sessions);
  const adapter = new JcodeAdapter({ connect: daemon.connect, maxWatched: 6 });
  await adapter.listWithActivity();
  await tick(); await tick();
  assert.equal(daemon.attached.length, 4, 'at most 4 new attachments per listing');
  await adapter.listWithActivity();
  await tick(); await tick();
  assert.equal(daemon.attached.length, 6, 'never more than maxWatched');
  await adapter.listWithActivity();
  await tick(); await tick();
  assert.equal(daemon.attached.length, 6);
  await adapter.close();
});

test('detaches sessions that stop being live and backs off after a dropped stream', async () => {
  const sessions = [
    { session_id: 'a', status: 'running', user_connected: false },
    { session_id: 'b', status: 'running', user_connected: false }
  ];
  const daemon = fakeDaemon(sessions);
  const adapter = new JcodeAdapter({ connect: daemon.connect });
  await adapter.listWithActivity();
  await tick(); await tick();
  assert.deepEqual([...daemon.attached].sort(), ['a', 'b']);

  sessions[0].status = 'idle';
  await adapter.listWithActivity();
  await tick(); await tick();
  assert.deepEqual(daemon.attached, ['b']);
  assert.ok(daemon.detached.includes('a'));

  daemon.streams.get('b').fail(new Error('daemon went away'));
  await tick(); await tick(); await tick();
  assert.deepEqual(daemon.attached, []);
  await adapter.listWithActivity();
  await tick(); await tick();
  assert.deepEqual(daemon.attached, [], 'a dropped watcher is not reattached immediately');
  await adapter.close();
});

test('marks expired live observations as unknown', async () => {
  const adapter = new JcodeAdapter({ connect: async () => ({
    listSessions: async () => [{ session_id: 'open-1', status: 'idle', user_connected: true }]
  }) });
  await adapter.list();
  adapter.observed.set('open-1', { status: 'approval', at: Date.now() - 120_001 });
  const [session] = await adapter.listWithActivity();
  assert.equal(session.live_status, 'unknown');
  assert.equal(session.activity_state, 'unknown');
  assert.equal(session.activity_source, 'event');
  assert.equal(session.live_status_stale, true);
});

test('discovery is read-only and does not attach sessions without activity support', async () => {
  let attachCalls = 0;
  const sessions = [
    { session_id: 'desktop-1', status: 'idle', user_connected: true },
    { session_id: 'desktop-2', status: 'idle', user_connected: true },
    { session_id: 'saved-1', status: 'idle', user_connected: false }
  ];
  const adapter = new JcodeAdapter({ connect: async () => ({
    listSessions: async () => sessions,
    attachSession: async () => { attachCalls++; }
  }) });

  const discovered = await adapter.listWithActivity();
  assert.deepEqual(discovered.map((s) => s.user_connected), [true, true, false]);
  assert.equal(attachCalls, 0);
});

test('one stream attachment is shared by listeners and detached on final release', async () => {
  const calls = [];
  let resolveNext;
  let stopped = false;
  const stream = {
    async next() {
      if (stopped) return { done: true, value: undefined };
      return new Promise((resolve) => { resolveNext = resolve; });
    },
    async return() {
      stopped = true;
      resolveNext?.({ done: true, value: undefined });
      calls.push(['stream.return']);
      return { done: true, value: undefined };
    },
    [Symbol.asyncIterator]() { return this; }
  };
  const client = {
    events: () => stream,
    attachSession: async (id) => calls.push(['attachSession', id]),
    detachSession: async (id) => calls.push(['detachSession', id]),
    close: async () => calls.push(['close'])
  };
  let connections = 0;
  const adapter = new JcodeAdapter({ connect: async () => { connections++; return client; } });
  const received = [];
  const releaseOne = await adapter.listen('desktop-1', (event) => received.push(['one', event]));
  const releaseTwo = await adapter.listen('desktop-1', (event) => received.push(['two', event]));

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connections, 1);
  assert.deepEqual(calls, [['attachSession', 'desktop-1']]);
  resolveNext?.({ done: false, value: { ev: 'text_delta', session_id: 'desktop-1', text: 'ok' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(received, [
    ['one', { ev: 'text_delta', session_id: 'desktop-1', text: 'ok' }],
    ['two', { ev: 'text_delta', session_id: 'desktop-1', text: 'ok' }]
  ]);

  releaseOne();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [['attachSession', 'desktop-1']]);
  releaseTwo();
  await adapter.watching.get('desktop-1')?.stopping;
  assert.deepEqual(calls, [
    ['attachSession', 'desktop-1'],
    ['stream.return'],
    ['detachSession', 'desktop-1'],
    ['close']
  ]);
  assert.equal(adapter.watching.has('desktop-1'), false);
});

test('reconnecting a stream creates a fresh attachment without affecting other sessions', async () => {
  const clients = [];
  const makeClient = (number) => {
    const calls = [];
    let stopped = false;
    const stream = {
      async next() { return stopped ? { done: true } : new Promise(() => {}); },
      async return() { stopped = true; calls.push(['return']); return { done: true }; },
      [Symbol.asyncIterator]() { return this; }
    };
    const client = {
      calls,
      events: () => stream,
      attachSession: async (id) => calls.push(['attach', id]),
      detachSession: async (id) => calls.push(['detach', id]),
      close: async () => calls.push(['close'])
    };
    clients.push({ number, client });
    return client;
  };
  const adapter = new JcodeAdapter({ connect: async () => makeClient(clients.length + 1) });
  const releaseFirst = await adapter.listen('desktop-1', () => {});
  await new Promise((resolve) => setImmediate(resolve));
  releaseFirst();
  await adapter.watching.get('desktop-1')?.stopping;
  const releaseSecond = await adapter.listen('desktop-2', () => {});
  await new Promise((resolve) => setImmediate(resolve));
  releaseSecond();
  await adapter.watching.get('desktop-2')?.stopping;

  assert.equal(clients.length, 2);
  assert.deepEqual(clients.map(({ client }) => client.calls), [
    [['attach', 'desktop-1'], ['return'], ['detach', 'desktop-1'], ['close']],
    [['attach', 'desktop-2'], ['return'], ['detach', 'desktop-2'], ['close']]
  ]);
});

test('lists the most recently active sessions, not the bridge\'s alphabetical first N', async () => {
  const sessions = [
    { session_id: 'session_ant_1', updated_at_ms: 1_000 },
    { session_id: 'session_bee_2', updated_at_ms: 5_000 },
    { session_id: 'session_cat_3', updated_at_ms: 2_000, last_active_at_ms: 9_000 },
    { session_id: 'session_dog_4', updated_at_ms: 3_000 }
  ];
  const adapter = new JcodeAdapter({ connect: async () => ({ listSessions: async ({ limit }) => sessions.slice(0, limit) }) });
  assert.deepEqual((await adapter.list({ limit: 2 })).map((session) => session.session_id), ['session_cat_3', 'session_bee_2']);
});
