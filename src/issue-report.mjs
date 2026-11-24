import { promises as fsp } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const SECRET_PATTERNS = [
  /(authorization\s*:\s*bearer\s+)[^\s,;]+/gi,
  /(bearer\s+)[^\s,;]+/gi,
  /(password|passwd|token|secret|api[_-]?key|private[_-]?key)(\s*[=:]\s*)[^\s,;]+/gi,
  /(https?:\/\/[^\s/@]+):([^\s/@]+)@/gi
];

export function redactDiagnostics(value) {
  let text = String(value ?? '');
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, (...args) => {
    const match = args[0];
    if (/https?:\/\//i.test(match) && match.includes('@')) return match.replace(/:\S+@/, ':<redacted>@');
    return match.replace(/([=:]\s*|\s+)[^\s,;]+$/i, '$1<redacted>');
  });
  return text.replace(/[A-Za-z0-9_-]{32,}/g, '<redacted>');
}

async function recentLogText(configHome) {
  const roots = [path.join(configHome, 'logs'), path.join(os.tmpdir(), 'jcode-mobile')];
  const files = [];
  for (const root of roots) {
    const names = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of names) if (entry.isFile() && /\.(log|txt)$/i.test(entry.name)) {
      const file = path.join(root, entry.name);
      const stat = await fsp.stat(file).catch(() => null);
      if (stat) files.push({ file, mtime: stat.mtimeMs });
    }
  }
  const chunks = [];
  for (const { file } of files.sort((a, b) => b.mtime - a.mtime).slice(0, 4)) {
    const text = await fsp.readFile(file, 'utf8').catch(() => '');
    chunks.push(`## ${path.basename(file)}\n${redactDiagnostics(text).slice(-12000)}`);
  }
  return chunks.join('\n\n').slice(-40000) || 'No recent log files were available.';
}

export async function collectDiagnostics(configHome) {
  return redactDiagnostics(`JCode Mobile diagnostics\nNode ${process.version}\nPlatform ${process.platform}\nArchitecture ${process.arch}\nLogs:\n${await recentLogText(configHome)}`).slice(0, 50000);
}

export async function submitIssueReport({ configHome, title, description, diagnostics, fetchImpl = fetch, env = process.env }) {
  const body = `${description}\n\n## Diagnostics\n\n\`\`\`\n${redactDiagnostics(diagnostics)}\n\`\`\``.slice(0, 60000);
  const token = env.JCODE_MOBILE_GITHUB_TOKEN || env.GITHUB_TOKEN;
  const repository = env.JCODE_MOBILE_GITHUB_REPOSITORY || env.GITHUB_REPOSITORY;
  if (token && repository && /^[^/]+\/[^/]+$/.test(repository)) {
    const response = await fetchImpl(`https://api.github.com/repos/${repository}/issues`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'jcode-mobile' },
      body: JSON.stringify({ title, body, labels: ['user-report'] })
    });
    if (response.ok) {
      const result = await response.json().catch(() => ({}));
      return { submitted: true, url: typeof result.html_url === 'string' ? result.html_url : null };
    }
  }
  const reportsDir = path.join(configHome, 'reports');
  await fsp.mkdir(reportsDir, { recursive: true, mode: 0o700 });
  const id = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(4).toString('hex')}`;
  await fsp.writeFile(path.join(reportsDir, `${id}.md`), `# ${title}\n\n${body}\n`, { mode: 0o600 });
  return { submitted: false, reportId: id };
}
