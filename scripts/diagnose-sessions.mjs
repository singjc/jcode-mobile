// Read-only live presence probe. Does not attach or modify any session.
import { JcodeClient } from '@1jehuang/jcode-sdk';
const client = await JcodeClient.connect({ clientName: 'jcode-mobile-diagnostics/0.1.1' });
try {
  const sessions = await client.listSessions({ limit: 300 });
  const connected = sessions.filter(s => s.user_connected === true);
  const supported = sessions.some(s => Object.hasOwn(s, 'user_connected'));
  const states = new Map();
  for (const s of sessions) {
    const st = String(s.status ?? '<missing>');
    states.set(st, (states.get(st) || 0) + 1);
  }
  console.log('TOTAL_SAVED=' + sessions.length);
  console.log('PRESENCE_FIELD=' + (supported ? 'SUPPORTED' : 'NOT_REPORTED_BY_BRIDGE'));
  console.log('CONNECTED_CLIENT_SESSIONS=' + (supported ? connected.length : 'UNKNOWN'));
  console.log('STATUS_COUNTS=' + JSON.stringify(Object.fromEntries(states)));
  if (connected.length) {
    console.log('CONNECTED_SESSION_IDS_REDACTED=' + connected
      .map((s) => `${s.session_id.slice(0, 4)}…${s.session_id.slice(-4)}`)
      .join(','));
  }
  console.log('NOTE=Presence means a user client is attached, not necessarily a generating model turn.');
} finally {
  client.close();
}
