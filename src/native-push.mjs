import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { createSign } from 'node:crypto';
import http2 from 'node:http2';

const NATIVE_TOKEN_MAX = 4096;
const TOKEN_PATTERN = /^\S{16,4096}$/;
const base64url = (value) => Buffer.from(value).toString('base64url');

function invalid(message) { return Object.assign(new Error(message), { status: 400 }); }

export function normalizeNativePushDevice(value) {
  if (!value || typeof value !== 'object') throw invalid('Invalid native push registration');
  const platform = value.platform === 'ios' || value.platform === 'android' ? value.platform : '';
  const token = typeof value.token === 'string' ? value.token.trim() : '';
  if (!platform || !TOKEN_PATTERN.test(token) || token.length > NATIVE_TOKEN_MAX) throw invalid('Invalid native push token');
  const deviceId = typeof value.deviceId === 'string' && value.deviceId.trim() ? value.deviceId.trim().slice(0, 200) : null;
  return { platform, token, deviceId, preferences: { review: value.preferences?.review !== false, done: value.preferences?.done !== false } };
}

export async function loadNativePushDevices(configHome) {
  const file = path.join(configHome, 'native-push-devices.json');
  try {
    const entries = JSON.parse(await fsp.readFile(file, 'utf8'));
    await fsp.chmod(file, 0o600);
    const devices = new Map(Array.isArray(entries)
      ? entries.filter((entry) => entry?.platform && entry?.token).map((entry) => [`${entry.platform}:${entry.token}`, entry])
      : []);
    return { file, devices };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { file, devices: new Map() };
  }
}

export async function saveNativePushDevices(file, devices) {
  await fsp.writeFile(file, `${JSON.stringify([...devices.values()])}\n`, { mode: 0o600 });
  await fsp.chmod(file, 0o600);
}

async function readJsonFile(file) {
  if (!file) return null;
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function loadNativePushProviders(env = process.env) {
  let fcm = null;
  const serviceAccount = env.JCODE_MOBILE_FCM_SERVICE_ACCOUNT
    ? (env.JCODE_MOBILE_FCM_SERVICE_ACCOUNT.trim().startsWith('{') ? JSON.parse(env.JCODE_MOBILE_FCM_SERVICE_ACCOUNT) : await readJsonFile(env.JCODE_MOBILE_FCM_SERVICE_ACCOUNT))
    : await readJsonFile(env.GOOGLE_APPLICATION_CREDENTIALS);
  if (serviceAccount?.client_email && serviceAccount.private_key && serviceAccount.project_id) {
    fcm = { projectId: serviceAccount.project_id, clientEmail: serviceAccount.client_email, privateKey: serviceAccount.private_key };
  }
  let apns = null;
  const apnsKey = env.JCODE_MOBILE_APNS_KEY ? await fsp.readFile(env.JCODE_MOBILE_APNS_KEY, 'utf8').catch(() => '') : '';
  if (apnsKey && env.JCODE_MOBILE_APNS_KEY_ID && env.JCODE_MOBILE_APNS_TEAM_ID && env.JCODE_MOBILE_APNS_BUNDLE_ID) {
    apns = {
      key: apnsKey,
      keyId: env.JCODE_MOBILE_APNS_KEY_ID,
      teamId: env.JCODE_MOBILE_APNS_TEAM_ID,
      bundleId: env.JCODE_MOBILE_APNS_BUNDLE_ID,
      production: env.JCODE_MOBILE_APNS_PRODUCTION === '1' || env.JCODE_MOBILE_APNS_PRODUCTION === 'true'
    };
  }
  return { fcm, apns };
}

function jwt(privateKey, header, claims) {
  const encodedHeader = base64url(JSON.stringify(header));
  const encodedClaims = base64url(JSON.stringify(claims));
  const input = `${encodedHeader}.${encodedClaims}`;
  const signer = createSign('sha256');
  signer.update(input);
  return `${input}.${signer.sign({ key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

function responseBody(response) {
  return response.text().then((text) => {
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    return { response, data };
  });
}

async function fcmAccessToken(provider) {
  if (provider.accessToken && provider.accessTokenExpiresAt > Date.now() + 60_000) return provider.accessToken;
  const assertion = jwt(provider.privateKey, { alg: 'RS256', typ: 'JWT' }, {
    iss: provider.clientEmail,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(Date.now() / 1000) + 3600
  });
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion })
  });
  const { data } = await responseBody(response);
  if (!response.ok || !data?.access_token) throw new Error(`FCM OAuth token request failed (${response.status})`);
  provider.accessToken = data.access_token;
  provider.accessTokenExpiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;
  return provider.accessToken;
}

async function sendFcm(provider, device, notification) {
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(provider.projectId)}/messages:send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await fcmAccessToken(provider)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ message: { token: device.token, notification: { title: notification.title, body: notification.body }, data: notification.data } })
  });
  const { data } = await responseBody(response);
  if (!response.ok) {
    const error = new Error(`FCM delivery failed (${response.status})`);
    error.statusCode = response.status;
    error.providerData = data;
    throw error;
  }
}

function sendApns(provider, device, notification) {
  const host = provider.production ? 'api.push.apple.com' : 'api.sandbox.push.apple.com';
  const token = jwt(provider.key, { alg: 'ES256', kid: provider.keyId }, { iss: provider.teamId, iat: Math.floor(Date.now() / 1000) });
  return new Promise((resolve, reject) => {
    const client = http2.connect(`https://${host}`);
    const request = client.request({
      ':method': 'POST',
      ':path': `/3/device/${encodeURIComponent(device.token)}`,
      authorization: `bearer ${token}`,
      'apns-topic': provider.bundleId,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'content-type': 'application/json'
    });
    let body = '';
    let status = 0;
    request.setEncoding('utf8');
    request.on('response', (headers) => { status = Number(headers[':status'] || 0); });
    request.on('data', (chunk) => { body += chunk; });
    request.on('error', (error) => { client.close(); reject(error); });
    request.on('end', () => {
      client.close();
      if (status >= 200 && status < 300) return resolve();
      const error = new Error(`APNs delivery failed (${status || 'unknown'})`);
      error.statusCode = status;
      try { error.providerData = body ? JSON.parse(body) : null; } catch { error.providerData = null; }
      reject(error);
    });
    request.end(JSON.stringify({ aps: { alert: { title: notification.title, body: notification.body }, sound: 'default' }, ...notification.data }));
  });
}

export async function sendNativePush(providers, devices, notification) {
  const results = [];
  await Promise.all([...devices.values()].map(async (device) => {
    if (device.preferences?.[notification.kind] === false) return;
    const provider = providers[device.platform === 'android' ? 'fcm' : 'apns'];
    if (!provider) return;
    try {
      if (device.platform === 'android') await sendFcm(provider, device, notification);
      else await sendApns(provider, device, notification);
      device.lastUsedAt = Date.now();
      results.push({ device, ok: true });
    } catch (error) {
      results.push({ device, ok: false, error });
    }
  }));
  return results;
}

export function nativePushStatus(providers, devices) {
  return {
    available: devices.size > 0,
    configured: { android: !!providers.fcm, ios: !!providers.apns },
    registered: devices.size
  };
}
