#!/usr/bin/env node
const base = (process.argv[2] || 'http://127.0.0.1:4173').replace(/\/$/, '');
const checks = ['/healthz', '/', '/js/main.js', '/style.css'];

for (const route of checks) {
  const response = await fetch(base + route, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) throw new Error(`${route} returned HTTP ${response.status}`);
  const body = await response.text();
  if (!body) throw new Error(`${route} returned an empty response`);
  console.log(`${route}=OK`);
}

const health = await (await fetch(base + '/healthz')).json();
if (health.ok !== true || health.service !== 'jcode-mobile') throw new Error('Health response is invalid');
console.log(`JCode Mobile smoke check passed: ${base}`);
