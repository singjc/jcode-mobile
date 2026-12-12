// Owner-only persistent state under ~/.config/jcode-mobile: the access
// password, hashed login sessions, and Web Push keys/subscriptions.
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import * as webPush from 'web-push';
import { bad } from './http.mjs';

async function readJson(file) {
  try {
    const value = JSON.parse(await fsp.readFile(file, 'utf8'));
    await fsp.chmod(file, 0o600);
    return value;
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function writePrivateJson(file, value) {
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await fsp.writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  await fsp.rename(temporary, file);
  await fsp.chmod(file, 0o600);
}

export async function loadPassword(configHome) {
  await fsp.mkdir(configHome, { recursive: true, mode: 0o700 });
  const passFile = path.join(configHome, 'password');
  try {
    const password = (await fsp.readFile(passFile, 'utf8')).trim();
    if (!password) throw bad('Password file is empty');
    await fsp.chmod(passFile, 0o600);
    return { password, passFile };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const password = randomBytes(24).toString('base64url');
  try { await fsp.writeFile(passFile, `${password}\n`, { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; return loadPassword(configHome); }
  return { password, passFile };
}

/** Login sessions keyed by the SHA-256 of the cookie token. Tokens never touch disk. */
export async function loadLoginSessions(configHome) {
  const file = path.join(configHome, 'sessions.json');
  const entries = await readJson(file);
  const sessions = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry?.hash === 'string' && /^[a-f0-9]{64}$/.test(entry.hash) && Number.isFinite(entry.expiresAt) && entry.expiresAt > Date.now()) {
      sessions.set(entry.hash, { createdAt: Number(entry.createdAt) || Date.now(), expiresAt: entry.expiresAt });
    }
  }
  const save = () => writePrivateJson(file, [...sessions].map(([hash, value]) => ({ hash, ...value })));
  const prune = () => {
    let changed = false;
    for (const [hash, session] of sessions) if (session.expiresAt <= Date.now()) { sessions.delete(hash); changed = true; }
    return changed;
  };
  if (prune()) await save();
  return { file, sessions, save, prune };
}

export async function loadPushState(configHome) {
  const keyFile = path.join(configHome, 'push-keys.json');
  let keys = await readJson(keyFile);
  if (typeof keys?.publicKey !== 'string' || typeof keys?.privateKey !== 'string') {
    keys = webPush.generateVAPIDKeys();
    await writePrivateJson(keyFile, keys);
  }
  const file = path.join(configHome, 'push-subscriptions.json');
  const entries = await readJson(file);
  const subscriptions = new Map(Array.isArray(entries) ? entries.filter((entry) => entry?.endpoint).map((entry) => [entry.endpoint, entry]) : []);
  return { keys, file, subscriptions, save: () => writePrivateJson(file, [...subscriptions.values()]) };
}

export function normalizePushPreferences(value) {
  return { review: value?.review !== false, done: value?.done !== false };
}

export function normalizePushSubscription(value) {
  if (!value || typeof value !== 'object' || typeof value.endpoint !== 'string' || !/^https:\/\//.test(value.endpoint) || value.endpoint.length > 2048) throw bad('Invalid push subscription');
  if (!value.keys || typeof value.keys.p256dh !== 'string' || typeof value.keys.auth !== 'string' || value.keys.p256dh.length > 512 || value.keys.auth.length > 512) throw bad('Invalid push subscription keys');
  return {
    endpoint: value.endpoint,
    expirationTime: Number.isFinite(value.expirationTime) ? value.expirationTime : null,
    keys: { p256dh: value.keys.p256dh, auth: value.keys.auth }
  };
}
