import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, mkdir, writeFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { collectDiagnostics, redactDiagnostics, submitIssueReport } from '../src/issue-report.mjs';

test('redacts credentials and long secret-like values from diagnostics', () => {
  const output = redactDiagnostics('token=abc123 password: hunter2 Authorization: Bearer secret https://user:pass@example.test ' + 'a'.repeat(40));
  assert.doesNotMatch(output, /abc123|hunter2|secret|user:pass|a{40}/);
  assert.match(output, /<redacted>/);
});

test('collects recent logs with bounded redacted output', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'jcode-report-'));
  try {
    await mkdir(path.join(home, 'logs'));
    await writeFile(path.join(home, 'logs', 'mobile.log'), 'password=do-not-share\nhello');
    const diagnostics = await collectDiagnostics(home);
    assert.match(diagnostics, /mobile\.log/);
    assert.doesNotMatch(diagnostics, /do-not-share/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('submits GitHub issue when configured without exposing token in body', async () => {
  const calls = [];
  const result = await submitIssueReport({ configHome: await mkdtemp(path.join(os.tmpdir(), 'jcode-report-')), title: 'Broken', description: 'Steps to reproduce', diagnostics: 'token=secret-value', env: { GITHUB_TOKEN: 'github-secret', GITHUB_REPOSITORY: 'owner/repo' }, fetchImpl: async (url, options) => { calls.push([url, options]); return { ok: true, json: async () => ({ html_url: 'https://github.com/owner/repo/issues/1' }) }; } });
  assert.equal(result.submitted, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0][1].headers.Authorization, /github-secret/);
  assert.doesNotMatch(calls[0][1].body, /secret-value/);
});
