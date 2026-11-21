/** Attach to the interactive daemon, never launch an isolated JCode instance. */
export class JcodeAdapter {
  constructor({ connect } = {}) {
    this.connectFn = connect ?? (async () => {
      const { JcodeClient } = await import('@1jehuang/jcode-sdk');
      return JcodeClient.connect({ clientName: 'jcode-mobile-local/0.1.3' });
    });
    this.client = null;
    this.connecting = null;
    this.watching = new Map();
    this.observed = new Map();
  }
  async getClient() {
    if (this.client) return this.client;
    if (!this.connecting) {
      this.connecting = this.connectFn().then((client) => {
        this.client = client;
        this.observed.clear(); // Never carry live-state assumptions across daemon connections.
        return client;
      })
        .finally(() => { this.connecting = null; });
    }
    return this.connecting;
  }
  async call(method, ...args) {
    try {
      const client = await this.getClient();
      return await client[method](...args);
    } catch (error) {
      // A fresh call after a socket disconnect can establish a new bridge connection.
      if (['disconnected', 'connect_failed', 'timeout'].includes(error?.code)) {
        this.client = null;
      }
      throw error;
    }
  }
  // JCode SessionInfo.user_connected reports an attached user client; status
  // describes agent activity. Neither should be inferred from the other.
  list() { return this.call('listSessions', { limit: 300 }); }
  async listWithActivity() {
    const sessions = await this.list();
    return sessions.map((s) => {
      const observation = this.observed.get(s.session_id);
      if (!observation) return { ...s, activity_state: 'unknown', activity_source: 'none' };
      const stale = Date.now() - observation.at > 120_000;
      return {
        ...s,
        live_status: stale ? 'unknown' : observation.status,
        live_observed_at: observation.at,
        live_status_stale: stale,
        activity_state: stale ? 'unknown' : observation.status,
        activity_source: 'event'
      };
    });
  }
  observe(event) {
    if (typeof event?.session_id !== 'string' || !event.session_id) return;
    let activity;
    if (event.ev === 'session_status' && typeof event.status === 'string') activity = event.status;
    else if (event.ev === 'permission_request') activity = 'approval';
    else if (['message_accepted', 'reasoning_delta', 'text_delta', 'tool_start', 'tool_exec', 'tool_input_delta', 'background_progress'].includes(event.ev)) activity = 'running';
    else if (event.ev === 'turn_done') activity = 'idle';
    if (activity) this.observed.set(event.session_id, { status: activity, at: Date.now() });
  }
  history(id, limit = 120) { return this.call('peekSession', id, limit); }
  async start(id, path) {
    const client = await this.getClient();
    return client.createSession(path);
  }
  async withAttachedClient(id, operation) {
    // Keep mutating operations on short-lived connections. A persistent
    // attachment would make the mobile client appear as a desktop user.
    const client = await this.connectFn();
    let attached = false;
    try {
      await client.attachSession(id);
      attached = true;
      return await operation(client);
    } finally {
      if (attached && typeof client.detachSession === 'function') {
        await client.detachSession(id).catch(() => {});
      }
      await client.close?.();
    }
  }
  send(id, message) {
    return this.withAttachedClient(id, (client) => client.sendMessage(id, message));
  }
  cancel(id) {
    return this.withAttachedClient(id, (client) => client.cancel(id));
  }
  decision(id, requestId, value) {
    return this.withAttachedClient(id, (client) => client.respondToPermission(id, requestId, value));
  }
  async rename(id, title) { return this.call('renameSession', id, title); }
  async listen(id, emit) {
    let state = this.watching.get(id);
    if (!state) {
      state = { listeners: new Set(), alive: true, stopping: null, client: null, stream: null, attached: false };
      this.watching.set(id, state);
      state.task = this.runWatcher(id, state);
    }
    state.listeners.add(emit);
    return () => {
      state.listeners.delete(emit);
      if (!state.listeners.size) void this.stopWatcher(id, state);
    };
  }
  async runWatcher(id, state) {
    let stream;
    try {
      const client = await this.connectFn();
      state.client = client;
      if (!state.alive) return;
      stream = client.events(id);
      state.stream = stream;
      await client.attachSession(id);
      state.attached = true;
      if (!state.alive) return;
      for await (const event of stream) {
        if (!state.alive) break;
        this.observe(event);
        for (const callback of state.listeners) callback(event);
      }
      if (state.alive) {
        for (const callback of state.listeners) callback({ ev: 'stream_error', message: 'JCode event stream ended' });
      }
    } catch (error) {
      if (state.alive) {
        for (const callback of state.listeners) callback({ ev: 'stream_error', message: error?.message || 'Stream disconnected' });
      }
    } finally {
      await this.stopWatcher(id, state, stream);
    }
  }
  async stopWatcher(id, state, stream = state.stream) {
    if (state.stopping) return state.stopping;
    state.alive = false;
    state.stopping = (async () => {
      await stream?.return?.();
      if (state.attached && typeof state.client?.detachSession === 'function') {
        await state.client.detachSession(id).catch(() => {});
      }
      await state.client?.close?.();
      if (this.watching.get(id) === state) this.watching.delete(id);
    })();
    return state.stopping;
  }
  async close() {
    await Promise.all([...this.watching].map(([id, state]) => this.stopWatcher(id, state)));
    await this.client?.close?.();
    this.client = null;
  }
}
