import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.mjs';

const password = process.env.JCODE_MOBILE_E2E_PASSWORD;
if (!password) throw new Error('Set JCODE_MOBILE_E2E_PASSWORD for the isolated E2E server.');

const configHome = await mkdtemp(path.join(os.tmpdir(), 'jcode-mobile-e2e-'));
await writeFile(path.join(configHome, 'password'), `${password}\n`, { mode: 0o600 });

const now = Date.now();
const session = {
  session_id: 'e2e-session',
  title: 'Mobile E2E',
  status: 'idle',
  user_connected: true,
  working_dir: '/workspace/project',
  updated_at_ms: now,
  last_active_at_ms: now
};
const calls = [];
const adapter = {
  list: async () => [session],
  listWithActivity: async () => [session],
  historyWithImages: async () => ({
    messages: [
      { role: 'user', content: 'Show the results' },
      { role: 'assistant', content: '**Checking the test results**' },
      { role: 'tool', content: 'all 44 tests passed', tool: { name: 'bash', detail: 'npm test' } },
      { role: 'assistant', content: [
        '# Results', '', '| Check | Result |', '| --- | --- |', '| Login | Passed |', '| Mobile layout | Passed |', '',
        '```mermaid', 'flowchart TD', '  F[FASTA] --> E[Make target-decoy pairs<br/>digest + decoys]', '  E -->|predict| P[Predict RT, IM, MS2]:::new',
        '  P --> SV{Survey each run}', '  SV --> OUT[Quantification + reports]', '  classDef new fill:#d4f7d4,stroke:#2a2;', '```', '',
        '```mermaid', 'flowchart TD', '  A --> (((broken', '```'
      ].join('\n') }
    ],
    images: []
  }),
  runtime: async () => ({
    available: true,
    provider: 'OpenAI',
    model: 'gpt-e2e',
    available_routes: 2,
    route_count: 3,
    tracked_turns: 4,
    selected_turns: 4,
    token_usage: { input: 1200, output: 340, turns: 1 },
    limits: null,
    limits_note: 'Not reported by isolated test bridge'
  }),
  settings: async () => ({
    available: true,
    models: [
      { id: 'openai/gpt-e2e', provider: 'OpenAI', available: true },
      { id: 'anthropic/claude-e2e', provider: 'Claude', available: true }
    ],
    current_model: 'openai/gpt-e2e',
    current_provider: 'OpenAI',
    current_effort: 'medium',
    effort_options: ['minimal', 'low', 'medium', 'high'],
    supports_model: true,
    supports_effort: true,
    setModel: async () => {},
    setEffort: async () => {},
    accounts: [{ provider: 'OpenAI', label: 'e2e-account', email: 'e2e@example.invalid' }]
  }),
  listen: async (_id, emit) => {
    emit({ ev: 'status', status: 'idle' });
    return () => {};
  },
  send: async (id, prompt) => calls.push(['send', id, prompt]),
  cancel: async (id) => calls.push(['cancel', id]),
  setModel: async () => {},
  setEffort: async () => {},
  decision: async () => {},
  rename: async () => {},
  interrupt: async (id, prompt) => calls.push(['interrupt', id, prompt]),
  compact: async () => ({ message: 'Compaction scheduled' }),
  todos: async () => ({ todos: [
    { content: 'Write the mobile UI', status: 'completed' },
    { content: 'Verify on a phone', status: 'in_progress' }
  ] }),
  findFiles: async () => ['src/server.mjs', 'public/js/main.js'],
  readFile: async (_id, filePath) => ({ path: filePath, content: `// contents of ${filePath}\n`, size: 24 }),
  searchText: async () => [{ path: 'src/server.mjs', line: 1, preview: 'import http' }]
};

const port = Number(process.env.JCODE_MOBILE_E2E_PORT || 4174);
const app = await createApp({ adapter, configHome, port, host: '127.0.0.1' });
console.log(`E2E server ready on http://127.0.0.1:${app.address.port}`);

let closing;
async function close() {
  if (closing) return closing;
  closing = app.close().finally(() => rm(configHome, { recursive: true, force: true }));
  return closing;
}
process.once('SIGTERM', () => { void close().finally(() => process.exit(0)); });
process.once('SIGINT', () => { void close().finally(() => process.exit(0)); });
