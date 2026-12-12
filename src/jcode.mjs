import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { MAX_DEPTH, compactMessage, findHistoryImage, pageFromFull, pageFromPeek } from './history.mjs';
import { readJournal, readSnapshot, snapshotKey } from './journal.mjs';

const execFile = promisify(execFileCallback);

// Live activity is observed with one attachment per watched session. Attaching
// resumes the session in the JCode daemon and marks it active, so watching every
// listed session (the SDK's globalEvents) re-opened hundreds of finished swarm
// workers at once and pushed real sessions down the JCode session list. Only
// sessions that are already live are watched, the set is capped, new
// attachments are staggered, and failed ones back off before retrying.
const DEFAULT_MAX_WATCHED = 12;
const MAX_NEW_WATCHERS_PER_LIST = 4;
const WATCH_RETRY_MS = 60_000;
// Full history needs an attachment and returns every message and image, which
// takes seconds and hundreds of MB for long sessions. Above this transcript
// size the condensed `peek_session` view is used instead.
const FULL_HISTORY_MAX_BYTES = 8 * 1024 * 1024;
// Snapshots up to this size are parsed directly from ~/.jcode/sessions
// (about 0.6 s and a few hundred MB of transient memory at the limit).
const LOCAL_HISTORY_MAX_BYTES = 160 * 1024 * 1024;
const SNAPSHOT_CACHE_ENTRIES = 2;
const HISTORY_CACHE_MS = 30_000;
const HISTORY_CACHE_ENTRIES = 4;
// Session lookup covers far more than the visible list so older sessions
// (and archived ones) can still be opened by ID.
const CATALOG_LIMIT = 2000;
const CATALOG_TTL_MS = 15_000;
const recency = (session) => Math.max(Number(session?.updated_at_ms) || 0, Number(session?.last_active_at_ms) || 0);
const unsupported = () => Object.assign(new Error('This JCode bridge does not support that action. Update jcode on your workstation.'), { status: 501 });

/** Attach to the interactive daemon, never launch an isolated JCode instance. */
export class JcodeAdapter {
  constructor({ connect, maxWatched, sessionsDir } = {}) {
    this.sessionsDir = sessionsDir;
    this.snapshotCache = new Map();
    this.snapshotParse = Promise.resolve();
    this.canUseUsageCommand = !connect;
    this.connectFn = connect ?? (async () => {
      const { JcodeClient } = await import('@1jehuang/jcode-sdk');
      return JcodeClient.connect({ clientName: 'jcode-mobile-local/0.2.0' });
    });
    this.client = null;
    this.connecting = null;
    this.watching = new Map();
    this.observed = new Map();
    this.usage = new Map();
    this.selected = new Map();
    this.accounts = new Map();
    this.accountEmailsLoaded = false;
    this.background = new Map();
    this.activityDetails = new Map();
    this.activityWatchers = new Map();
    this.watchFailures = new Map();
    const envMax = Number.parseInt(process.env.JCODE_MOBILE_MAX_WATCHED ?? '', 10);
    this.maxWatched = Number.isInteger(maxWatched) && maxWatched >= 0 ? maxWatched
      : Number.isInteger(envMax) && envMax >= 0 ? envMax : DEFAULT_MAX_WATCHED;
    this.presenceBaseline = new Map();
    this.eventListeners = new Set();
    this.historyCache = new Map();
    this.catalog = null;
  }
  async getClient() {
    if (this.client) return this.client;
    if (!this.connecting) {
      this.connecting = this.connectFn().then((client) => {
        this.client = client;
        this.observed.clear(); // Never carry live-state assumptions across daemon connections.
        this.usage.clear();
        this.selected.clear();
        this.accounts.clear();
        this.accountEmailsLoaded = false;
        this.background.clear();
        this.activityDetails.clear();
        return client;
      })
        .finally(() => { this.connecting = null; });
    }
    return this.connecting;
  }
  async call(method, ...args) {
    let client;
    try {
      client = await this.getClient();
      return await client[method](...args);
    } catch (error) {
      // The SDK can surface a closed socket as a generic error. Drop the
      // cached client for every failed request so the next call reconnects.
      if (this.client === client) {
        this.client = null;
        await client?.close?.().catch(() => {});
      }
      throw error;
    }
  }
  // JCode SessionInfo.user_connected reports an attached user client; status
  // describes agent activity. Neither should be inferred from the other.
  // The bridge applies `limit` in session-ID (alphabetical) order, not by
  // recency, so a small limit returns arbitrary old sessions. Fetch the whole
  // catalog, then keep the most recently active ones.
  async list({ limit = 300, includeArchived = false } = {}) {
    const sessions = await this.call('listSessions', includeArchived ? { limit: CATALOG_LIMIT, includeArchived: true } : { limit: CATALOG_LIMIT });
    return sessions.sort((a, b) => recency(b) - recency(a)).slice(0, limit);
  }
  /** Resolve any known session, including ones beyond the visible list. */
  async findSession(id) {
    if (this.catalog && Date.now() - this.catalog.at < CATALOG_TTL_MS && this.catalog.byId.has(id)) return this.catalog.byId.get(id);
    const sessions = await this.call('listSessions', { limit: CATALOG_LIMIT, includeArchived: true });
    this.catalog = { at: Date.now(), byId: new Map(sessions.map((session) => [session.session_id, session])) };
    return this.catalog.byId.get(id) || null;
  }
  forgetCatalog() { this.catalog = null; }
  async listWithActivity(options) {
    const sessions = await this.list(options);
    const presenceSupported = sessions.some((s) => Object.hasOwn(s, 'user_connected'));
    if (presenceSupported) {
      for (const session of sessions) {
        if (!this.presenceBaseline.has(session.session_id)) {
          this.presenceBaseline.set(session.session_id, session.user_connected === true);
        }
      }
    }
    this.reconcileActivityWatchers(sessions);
    const withActivity = sessions.map((s) => {
      const normalized = presenceSupported && this.activityWatchers.has(s.session_id) && this.presenceBaseline.has(s.session_id)
        ? { ...s, user_connected: this.presenceBaseline.get(s.session_id) }
        : s;
      const observation = this.observed.get(normalized.session_id);
      const persisted = this.persistedActivity(normalized);
      if (!observation) {
        return persisted
          ? { ...normalized, live_status: persisted, activity_state: persisted, activity_source: 'session', activity_detail: this.activityDetail(normalized, persisted) }
          : { ...normalized, activity_state: 'unknown', activity_source: 'none' };
      }
      const stale = Date.now() - observation.at > 120_000;
      const observedStatus = /^(attached|detached|connecting|disconnected)$/i.test(observation.status) ? null : observation.status;
      const liveStatus = stale ? null : observedStatus;
      if (!liveStatus && persisted) {
        return { ...normalized, live_status: persisted, live_observed_at: observation.at, live_status_stale: stale, activity_state: persisted, activity_source: 'session', activity_detail: this.activityDetail(normalized, persisted) };
      }
      if (!liveStatus) return { ...normalized, live_status: 'unknown', live_observed_at: observation.at, live_status_stale: stale, activity_state: 'unknown', activity_source: 'event', activity_detail: this.activityDetail(normalized, 'unknown') };
      return {
        ...normalized,
        live_status: liveStatus,
        live_observed_at: observation.at,
        live_status_stale: false,
        activity_state: liveStatus,
        activity_source: 'event',
        activity_detail: this.activityDetail(normalized, liveStatus)
      };
    });
    // The bridge's persisted status says "idle" for turns owned by a terminal
    // client. For sessions open in a terminal, the journal shows a turn in progress.
    await Promise.all(withActivity.map(async (session, index) => {
      if (!session.user_connected || /running|background|approval/.test(String(session.live_status))) return;
      const journal = await this.readJournal(session.session_id).catch(() => null);
      if (journal?.working) withActivity[index] = { ...session, live_status: 'running', activity_state: 'running', activity_source: 'journal', activity_detail: journal.detail };
    }));
    return withActivity;
  }
  /** Sessions worth a live attachment: a desktop user is on them or they are working. */
  watchCandidates(sessions) {
    const now = Date.now();
    const picked = [];
    for (const session of sessions) {
      const id = session?.session_id;
      if (typeof id !== 'string' || !id || session.archived) continue;
      const failedAt = this.watchFailures.get(id);
      if (failedAt && now - failedAt < WATCH_RETRY_MS) continue;
      const connected = this.presenceBaseline.has(id) ? this.presenceBaseline.get(id) : session.user_connected === true;
      const activity = this.persistedActivity(session);
      if (connected || activity === 'running' || activity === 'background') picked.push(id);
      if (picked.length >= this.maxWatched) break;
    }
    return picked;
  }
  reconcileActivityWatchers(sessions) {
    const wanted = new Set(this.watchCandidates(sessions));
    for (const [id, state] of this.activityWatchers) {
      if (!wanted.has(id)) void this.stopActivityWatcher(id, state);
    }
    let started = 0;
    for (const id of wanted) {
      if (this.activityWatchers.has(id)) continue;
      if (started >= MAX_NEW_WATCHERS_PER_LIST) break;
      this.startActivityWatcher(id);
      started++;
    }
  }
  startActivityWatcher(id) {
    const state = { alive: true, client: null, stream: null, attached: false, stopping: null, task: null };
    this.activityWatchers.set(id, state);
    state.task = (async () => {
      let failed = false;
      try {
        state.client = await this.connectFn();
        if (!state.alive) return;
        if (typeof state.client.events !== 'function' || typeof state.client.attachSession !== 'function') {
          failed = true;
          return;
        }
        state.stream = state.client.events(id);
        await state.client.attachSession(id);
        state.attached = true;
        for await (const event of state.stream) {
          if (!state.alive) break;
          this.observe(event, 'watch');
        }
        failed = state.alive;
      } catch {
        failed = state.alive;
      } finally {
        if (failed) this.watchFailures.set(id, Date.now());
        await this.stopActivityWatcher(id, state);
      }
    })();
    return state;
  }
  async stopActivityWatcher(id, state) {
    if (state.stopping) return state.stopping;
    state.alive = false;
    state.stopping = (async () => {
      await state.stream?.return?.().catch?.(() => {});
      if (state.attached && typeof state.client?.detachSession === 'function') {
        await state.client.detachSession(id).catch(() => {});
      }
      await state.client?.close?.()?.catch?.(() => {});
      if (this.activityWatchers.get(id) === state) this.activityWatchers.delete(id);
    })();
    return state.stopping;
  }
  async runtime(id) {
    return this.withAttachedClient(id, async (client) => {
      if (typeof client.getRuntimeInfo !== 'function') {
        return { available: false, reason: 'Runtime usage is not supported by this JCode bridge.' };
      }
      let info;
      try {
        info = await client.getRuntimeInfo(id);
      } catch {
        return { available: false, reason: 'Runtime usage is not available from this JCode bridge.' };
      }
      const route = info.routes?.find((candidate) => candidate.provider === info.provider && candidate.model === info.model)
        || info.routes?.find((candidate) => candidate.model === info.model);
      const tokenUsage = this.usage.get(id);
      const selected = this.selected.get(id);
      const accountLabel = selected?.account_label || this.accountLabel(route);
      return {
        available: true,
        provider: info.provider ?? selected?.provider ?? null,
        model: info.model ?? selected?.model ?? null,
        available_routes: Array.isArray(info.routes) ? info.routes.filter((candidate) => candidate.available).length : null,
        route_count: Array.isArray(info.routes) ? info.routes.length : null,
        tracked_turns: route?.usage?.count ?? null,
        selected_turns: route?.usage?.selection_count ?? null,
        token_usage: tokenUsage ? { ...tokenUsage } : null,
        reasoning_effort: selected?.effort ?? null,
        ...(accountLabel ? { account_label: accountLabel } : {}),
        ...(this.accountList().length ? { accounts: this.accountList() } : {}),
        limits: null,
        limits_note: 'The installed JCode bridge does not report provider limit values.'
      };
    });
  }
  accountLabel(route) {
    if (!route || typeof route !== 'object') return null;
    const apiMethod = typeof route.api_method === 'string' ? route.api_method : '';
    const apiMatch = apiMethod.match(/@([^\s]+)$/);
    if (apiMatch?.[1]) return apiMatch[1];
    const detail = typeof route.detail === 'string' ? route.detail : '';
    const detailMatch = detail.match(/\baccount\s+([^\s·,]+)/i);
    return detailMatch?.[1] || null;
  }
  rememberAccount(provider, label, email) {
    if (typeof label !== 'string' || !label.trim()) return;
    const rawProvider = typeof provider === 'string' && provider.trim() ? provider.trim() : null;
    const normalizedProvider = /openai/i.test(rawProvider || '') ? 'OpenAI' : /claude|anthropic/i.test(rawProvider || '') ? 'Claude' : rawProvider;
    const key = `${normalizedProvider || 'unknown'}:${label.trim()}`;
    const previous = this.accounts.get(key) || { provider: normalizedProvider, label: label.trim() };
    const normalizedEmail = typeof email === 'string' && email.trim() ? email.trim() : previous.email;
    this.accounts.set(key, normalizedEmail ? { ...previous, email: normalizedEmail } : previous);
  }
  accountList() {
    return [...this.accounts.values()].sort((a, b) => `${a.provider || ''}:${a.label}`.localeCompare(`${b.provider || ''}:${b.label}`));
  }
  async enrichAccountEmails() {
    if (!this.canUseUsageCommand || this.accountEmailsLoaded || !this.accounts.size) return;
    this.accountEmailsLoaded = true;
    try {
      const { stdout } = await execFile(process.env.JCODE_BIN || 'jcode', ['usage', '--provider', 'openai', '--json'], { timeout: 5_000, maxBuffer: 2 * 1024 * 1024 });
      const payload = JSON.parse(stdout);
      const openAiLabels = new Set();
      for (const entry of Array.isArray(payload?.providers) ? payload.providers : []) {
        const providerName = String(entry?.provider_name || '');
        const match = providerName.match(/^[^ -]+(?:\s+[^ -]+)*\s*-\s*(.*?)\s*\(([^)]+)\)/);
        const label = entry?.extra_info?.find?.(([key]) => key === 'Account label')?.[1] || match?.[1];
        const email = match?.[2];
        if (!label || !email) continue;
        const provider = /^openai/i.test(providerName) ? 'OpenAI' : providerName.split(' - ')[0] || null;
        if (provider === 'OpenAI') openAiLabels.add(label);
        this.rememberAccount(provider, label, email);
      }
      for (const key of this.accounts.keys()) {
        if (key.startsWith('OpenAI:') && !openAiLabels.has(key.slice('OpenAI:'.length))) this.accounts.delete(key);
      }
    } catch {
      // Account labels remain useful when the optional local usage command is unavailable.
    }
  }
  persistedActivity(session) {
    const sessionValue = String(session?.status ?? '').trim().toLowerCase();
    const hasSwarmStatus = typeof session?.swarm_status === 'string' && session.swarm_status.trim();
    const value = String(hasSwarmStatus ? session.swarm_status : session?.status ?? '').trim().toLowerCase();
    if (hasSwarmStatus && /run|working|busy|active|thinking|execut|processing|in[._ -]?progress/.test(value) && /idle|done|completed|finished|ready|stopped/.test(sessionValue)) return 'background';
    if (!hasSwarmStatus && /idle|done|completed|finished|ready|stopped/.test(value)) return null;
    if (/background|waiting[._ -]+for[._ -]+background/.test(value)) return 'background';
    if (/run|working|busy|active|thinking|execut|processing|in[._ -]?progress/.test(value)) return 'running';
    if (/idle|done|completed|finished|ready|stopped/.test(value)) return 'idle';
    return null;
  }
  activityDetail(session, activity) {
    const detail = this.activityDetails.get(session.session_id)?.text;
    if (detail) return detail;
    if (activity === 'background') return this.backgroundDescription(session.session_id);
    if (activity === 'approval') return 'Waiting for permission';
    return null;
  }
  backgroundDescription(id) {
    const tasks = this.background.get(id);
    if (!tasks?.size) return 'Background work is active; the bridge did not report a task name.';
    const task = [...tasks.values()][0];
    return ['Waiting for', task.label, task.summary, Number.isFinite(task.percent) ? `${task.percent}%` : 'in progress']
      .filter(Boolean).join(': ').slice(0, 300);
  }
  statusDetail(value) {
    const text = String(value ?? '').trim().toLowerCase();
    if (/permission|approval|input.required|waiting.for.user/.test(text)) return 'Waiting for permission';
    if (/background|waiting[._ -]+for[._ -]+background/.test(text)) return 'Waiting for background work';
    if (/queued|pending|not.started|waiting[._ -]+to[._ -]+start/.test(text)) return 'Waiting to start';
    if (/input|prompt/.test(text)) return 'Waiting for input';
    return null;
  }
  onEvent(listener) {
    if (typeof listener !== 'function') return () => {};
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }
  observe(event, source = 'session') {
    if (typeof event?.session_id !== 'string' || !event.session_id) return;
    for (const listener of this.eventListeners) {
      try { listener(event); } catch { /* Notification listeners cannot interrupt session handling. */ }
    }
    let activity;
    if (event.ev === 'model_info' || event.ev === 'runtime_info') {
      const previous = this.selected.get(event.session_id) || {};
      const accountLabel = event.account_label || event.provider_oauth_account_label || event.account?.label;
      const accountEmail = event.provider_oauth_email || event.account?.email;
      this.rememberAccount(event.provider, accountLabel, accountEmail);
      this.selected.set(event.session_id, {
        ...previous,
        provider: typeof event.provider === 'string' ? event.provider : previous.provider,
        model: typeof event.model === 'string' ? event.model : previous.model,
        account_label: typeof accountLabel === 'string' ? accountLabel : previous.account_label,
        account_email: typeof accountEmail === 'string' ? accountEmail : previous.account_email,
        effort: typeof event.reasoning_effort === 'string' ? event.reasoning_effort : previous.effort
      });
      return;
    }
    if (event.ev === 'account_usage') {
      const snapshot = event.account_usage || event.usage || event.account;
      const provider = event.provider || snapshot?.provider;
      const accountLabel = event.account_label || snapshot?.account_label || snapshot?.label;
      this.rememberAccount(provider, accountLabel, event.provider_oauth_email || snapshot?.email);
      return;
    }
    if (event.ev === 'token_usage') {
      // A selected session can be visible through both an activity watcher and
      // its per-session stream. Prefer the activity watcher when one exists so
      // one token event is not counted twice.
      if (source === 'session' && this.activityWatchers.has(event.session_id)) return;
      const previous = this.usage.get(event.session_id) || { input: 0, output: 0, cache_read_input: 0, cache_creation_input: 0, turns: 0 };
      for (const field of ['input', 'output', 'cache_read_input', 'cache_creation_input']) {
        if (Number.isFinite(event[field])) previous[field] += event[field];
      }
      previous.turns++;
      previous.observed_at = Date.now();
      this.usage.set(event.session_id, previous);
      return;
    }
    if (event.ev === 'background_progress' && typeof event.task_id === 'string' && event.task_id) {
      const tasks = this.background.get(event.session_id) || new Map();
      if (event.done === true) tasks.delete(event.task_id);
      else tasks.set(event.task_id, { label: event.label, summary: event.summary, percent: event.percent });
      if (tasks.size) this.background.set(event.session_id, tasks);
      else this.background.delete(event.session_id);
      if (tasks.size) this.activityDetails.set(event.session_id, { text: this.backgroundDescription(event.session_id), at: Date.now() });
      else this.activityDetails.delete(event.session_id);
      const previous = this.observed.get(event.session_id)?.status;
      activity = tasks.size ? 'background' : (previous === 'background' ? 'idle' : previous || 'idle');
    } else if (event.ev === 'session_status' && typeof event.status === 'string') {
      if (/^(attached|detached|connecting|disconnected)$/i.test(event.status)) return;
      const detail = this.statusDetail(event.status);
      if (detail && !this.background.has(event.session_id)) this.activityDetails.set(event.session_id, { text: detail, at: Date.now() });
      activity = this.hasBackground(event.session_id) && /idle|done|ready|waiting/i.test(event.status) ? 'background' : event.status;
    } else if (event.ev === 'permission_request') {
      const description = typeof event.description === 'string' ? event.description.trim().slice(0, 240) : '';
      this.activityDetails.set(event.session_id, { text: description ? `Waiting for permission: ${description}` : 'Waiting for permission', at: Date.now() });
      activity = 'approval';
    } else if (event.ev === 'background_tool_result') {
      if (event.moved === false) {
        this.activityDetails.delete(event.session_id);
        activity = this.hasBackground(event.session_id) ? 'background' : 'idle';
      } else {
        const toolName = typeof event.tool_name === 'string' ? event.tool_name.trim().slice(0, 120) : 'background tool';
        this.activityDetails.set(event.session_id, { text: `Waiting for ${toolName} result`, at: Date.now() });
        activity = 'background';
      }
    } else if (event.ev === 'wake_requested') {
      const reason = typeof event.reason === 'string' ? event.reason.trim().slice(0, 240) : '';
      this.activityDetails.set(event.session_id, { text: reason ? `Waking up: ${reason}` : 'Waking up', at: Date.now() });
      activity = 'background';
    } else if (['message_accepted', 'reasoning_delta', 'text_delta', 'tool_start', 'tool_exec', 'tool_input_delta'].includes(event.ev)) activity = 'running';
    else if (event.ev === 'turn_done') {
      if (!this.hasBackground(event.session_id)) this.activityDetails.delete(event.session_id);
      activity = this.hasBackground(event.session_id) ? 'background' : 'idle';
    }
    if (activity) this.observed.set(event.session_id, { status: activity, at: Date.now() });
  }
  hasBackground(id) { return (this.background.get(id)?.size || 0) > 0; }
  async settings(id) {
    return this.withAttachedClient(id, async (client) => {
      if (typeof client.listModels !== 'function') return { available: false, reason: 'Model selection is not supported by this JCode bridge.' };
      let catalog;
      try { catalog = await client.listModels(id); }
      catch { return { available: false, reason: 'Model selection is not available from this JCode bridge.' }; }
      let runtime = null;
      if (typeof client.getRuntimeInfo === 'function') {
        try { runtime = await client.getRuntimeInfo(id); } catch { /* model catalog is still useful */ }
      }
      const selected = this.selected.get(id) || {};
      const routes = Array.isArray(runtime?.routes) ? runtime.routes : [];
      const models = (Array.isArray(catalog?.models) ? catalog.models : []).map((model) => {
        const route = routes.find((candidate) => candidate.model === model);
        return { id: model, provider: route?.provider ?? null, available: route?.available !== false };
      });
      const currentModel = catalog?.current ?? runtime?.model ?? selected.model ?? null;
      const currentRoute = routes.find((route) => route.model === currentModel);
      const currentAccount = selected.account_label || this.accountLabel(currentRoute);
      for (const route of routes) this.rememberAccount(route.provider, this.accountLabel(route));
      await this.enrichAccountEmails();
      return {
        available: true,
        models,
        current_model: currentModel,
        current_provider: runtime?.provider ?? currentRoute?.provider ?? selected.provider ?? null,
        current_effort: selected.effort ?? null,
        ...(currentAccount ? { current_account: currentAccount } : {}),
        ...(selected.account_email ? { current_account_email: selected.account_email } : {}),
        ...(this.accountList().length ? { accounts: this.accountList() } : {}),
        effort_options: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
        supports_model: typeof client.setModel === 'function',
        supports_effort: typeof client.setReasoningEffort === 'function'
      };
    });
  }
  async setModel(id, model) {
    return this.withAttachedClient(id, async (client) => {
      if (typeof client.setModel !== 'function') throw Object.assign(new Error('Model switching is not supported by this JCode bridge.'), { status: 501 });
      await client.setModel(id, model);
      const selected = this.selected.get(id) || {};
      this.selected.set(id, { ...selected, model });
    });
  }
  async setEffort(id, effort) {
    return this.withAttachedClient(id, async (client) => {
      if (typeof client.setReasoningEffort !== 'function') throw Object.assign(new Error('Reasoning effort is not supported by this JCode bridge.'), { status: 501 });
      await client.setReasoningEffort(id, effort);
      const selected = this.selected.get(id) || {};
      this.selected.set(id, { ...selected, effort });
    });
  }
  history(id, limit = 120) { return this.call('peekSession', id, limit); }
  readJournal(id, options = {}) { return readJournal(id, { ...(this.sessionsDir ? { dir: this.sessionsDir } : {}), ...options }); }
  async historyImage(id, m, k) {
    const local = await this.localHistory(id).catch(() => null);
    return local ? findHistoryImage(local, m, k) : null;
  }
  /** Snapshot (cached by mtime and size) continued by the journal. */
  async localHistory(id) {
    const dir = this.sessionsDir ? { dir: this.sessionsDir } : {};
    const key = await snapshotKey(id, dir);
    if (!key) return null;
    let snapshot = this.snapshotCache.get(id);
    if (snapshot?.key !== key) {
      // One parse at a time bounds peak memory.
      const parse = this.snapshotParse.then(() => readSnapshot(id, { ...dir, maxBytes: LOCAL_HISTORY_MAX_BYTES }));
      this.snapshotParse = parse.catch(() => {});
      const parsed = await parse;
      if (!parsed) return null;
      snapshot = { key: parsed.key, messages: parsed.messages.map(compactMessage), images: parsed.images };
      this.snapshotCache.delete(id);
      this.snapshotCache.set(id, snapshot);
      while (this.snapshotCache.size > SNAPSHOT_CACHE_ENTRIES) this.snapshotCache.delete(this.snapshotCache.keys().next().value);
    }
    const journal = await this.readJournal(id, { seed: snapshot }).catch(() => null);
    return journal ? { messages: journal.messages, images: journal.images } : snapshot;
  }
  /**
   * One page of transcript, newest last. Small transcripts use the full
   * history (tools, images, turn boundaries); large ones use peek so opening
   * a 300 MB session costs about a second instead of timing out.
   */
  async historyPage(id, { limit = 60, before = 0, session } = {}) {
    const bytes = Number(session?.transcript_bytes);
    // Prefer JCode's own files: no attachment (so the session is not reopened),
    // and they include the journal and inline images.
    if (!Number.isFinite(bytes) || bytes <= LOCAL_HISTORY_MAX_BYTES) {
      const local = await this.localHistory(id).catch(() => null);
      if (local) return { ...pageFromFull(local, { limit, before, imageRefs: true }), mode: 'full' };
    }
    if (!Number.isFinite(bytes) || bytes <= FULL_HISTORY_MAX_BYTES) {
      try {
        // Older pages reuse the snapshot of an unchanged transcript; the newest page is always fresh.
        const full = await this.fullHistory(id, `${session?.updated_at_ms}:${bytes}`, { reuse: before > 0 });
        if (full) return { ...pageFromFull(full, { limit, before }), mode: 'full' };
      } catch (error) {
        if (!this.cannotShareLiveSession(error)) throw error;
      }
    }
    // peek reads only the last snapshot; the journal holds everything since.
    const [peeked, journal] = await Promise.all([
      this.history(id, Math.min(limit + before, MAX_DEPTH)),
      this.readJournal(id).catch(() => null)
    ]);
    return { ...pageFromPeek(peeked, { limit, before }, journal?.messages, journal?.images), mode: 'condensed' };
  }
  async fullHistory(id, cacheKey, { reuse = true } = {}) {
    const cached = this.historyCache.get(id);
    if (reuse && cacheKey && cached?.key === cacheKey && Date.now() - cached.at < HISTORY_CACHE_MS) return cached.value;
    const value = await this.withAttachedClient(id, (client) => typeof client.getHistoryWithImages === 'function' ? client.getHistoryWithImages(id) : null);
    if (!value) return null;
    this.historyCache.delete(id);
    this.historyCache.set(id, { key: `${cacheKey ?? ''}`, at: Date.now(), value });
    while (this.historyCache.size > HISTORY_CACHE_ENTRIES) this.historyCache.delete(this.historyCache.keys().next().value);
    return value;
  }
  async historyWithImages(id, limit = 120) {
    try {
      return await this.withAttachedClient(id, async (client) => {
        if (typeof client.getHistoryWithImages === 'function') return client.getHistoryWithImages(id);
        return { messages: await client.peekSession(id, limit), images: [] };
      });
    } catch (error) {
      if (this.cannotShareLiveSession(error)) return { messages: await this.history(id, limit), images: [] };
      throw error;
    }
  }
  cannotShareLiveSession(error) {
    return error?.code === 'unknown_session' || /already live|shared safely|not attached to session/i.test(error?.message || '');
  }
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
  send(id, message, images = []) {
    return this.withAttachedClient(id, (client) => client.sendMessage(id, message, images));
  }
  cancel(id) {
    return this.withAttachedClient(id, (client) => client.cancel(id));
  }
  decision(id, requestId, value) {
    return this.withAttachedClient(id, (client) => client.respondToPermission(id, requestId, value));
  }
  async rename(id, title) { this.forgetCatalog(); return this.call('renameSession', id, title); }
  /** Session-scoped request on a short-lived attachment (needed by most bridge commands). */
  attachedCall(id, method, ...args) {
    return this.withAttachedClient(id, async (client) => {
      if (typeof client[method] !== 'function') throw unsupported();
      return client[method](id, ...args);
    });
  }
  async unattachedCall(id, method, ...args) {
    const client = await this.getClient();
    if (typeof client[method] !== 'function') throw unsupported();
    return this.call(method, id, ...args);
  }
  // Terminal-parity commands. Each mirrors a JCode TUI action.
  interrupt(id, message, images = [], urgent = false) { return this.attachedCall(id, 'softInterruptWithImages', message, images, urgent); }
  cancelQueued(id) { return this.attachedCall(id, 'cancelSoftInterrupts'); }
  backgroundTool(id) { return this.attachedCall(id, 'backgroundToolResult'); }
  compact(id) { return this.attachedCall(id, 'compact'); }
  clear(id) { this.historyCache.delete(id); return this.attachedCall(id, 'clear'); }
  rewindUndo(id) { this.historyCache.delete(id); return this.attachedCall(id, 'rewindUndo'); }
  async fork(id) { this.forgetCatalog(); return this.attachedCall(id, 'forkSession'); }
  async archive(id) { this.forgetCatalog(); return this.unattachedCall(id, 'archiveSession'); }
  async restore(id) { this.forgetCatalog(); return this.unattachedCall(id, 'restoreSession'); }
  async setSaved(id, saved) { this.forgetCatalog(); return this.unattachedCall(id, 'setSessionSaved', saved); }
  async todos(id) {
    try { return await this.unattachedCall(id, 'todoState'); }
    catch (error) { if (error.status === 501) throw error; return this.attachedCall(id, 'todoState'); }
  }
  findFiles(id, query, limit) { return this.attachedCall(id, 'findFiles', query, limit); }
  readFile(id, filePath, maxBytes) { return this.attachedCall(id, 'readFile', filePath, maxBytes); }
  searchText(id, query, options) { return this.attachedCall(id, 'searchText', query, options); }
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
        this.observe(event, 'session');
        for (const callback of state.listeners) callback(event);
      }
      if (state.alive) {
        for (const callback of state.listeners) callback({ ev: 'stream_error', message: 'JCode event stream ended' });
      }
    } catch (error) {
      if (state.alive) {
        const ev = this.cannotShareLiveSession(error) ? 'stream_unavailable' : 'stream_error';
        for (const callback of state.listeners) callback({ ev, message: error?.message || 'Stream disconnected' });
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
    await Promise.all([...this.activityWatchers].map(([id, state]) => this.stopActivityWatcher(id, state)));
    this.watchFailures.clear();
    await Promise.all([...this.watching].map(([id, state]) => this.stopWatcher(id, state)));
    await this.client?.close?.();
    this.client = null;
    this.usage.clear();
    this.selected.clear();
    this.background.clear();
    this.activityDetails.clear();
    this.eventListeners.clear();
    this.historyCache.clear();
    this.catalog = null;
  }
}
