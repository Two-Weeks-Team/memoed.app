// Operator tool for enrolled question devices (Android, iOS, web).
//   node src/device-sessions.mjs --owner <uid> --workspace <id> --lane ios|web|android --session <sessionId>
//     marks that session revoked (proofs, grants and receipts stop) and frees its slot under the
//     per-account session cap.
//   node src/device-sessions.mjs --owner <uid> --lane ios|web --reset-quota
//     clears the account's session list for that lane (its live sessions keep working; revoke them first
//     if they should not).
// Reads MEMOED_FIREBASE_PROJECT_ID and GOOGLE_APPLICATION_CREDENTIALS and prints one JSON line.
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { openProductionFirestore } from './auth.mjs';
import { deviceQuestionLanes, workspacePaths } from './authority.mjs';
import { deviceQuotaPath } from './provisioning.mjs';

const roleByLane = new Map(Object.values(deviceQuestionLanes).map((lane) => [lane.platform, lane.role]));
const id = (text) => typeof text === 'string' && text.length > 0 && text.length <= 128 && !/[^A-Za-z0-9._:-]/u.test(text);

function failure(code) {
  return Object.assign(new Error(code), { code });
}

export async function revokeDeviceSession({ store, ownerId, workspaceId, lane, sessionId }) {
  const role = roleByLane.get(lane);
  if (!role || !id(ownerId) || !id(workspaceId) || !id(sessionId)) throw failure('invalid_session_arguments');
  const sessionPath = workspacePaths(ownerId, workspaceId)(deviceQuestionLanes[role].sessions, sessionId);
  const quotaPath = deviceQuotaPath(ownerId, role);
  return store.runTransaction(async (tx) => {
    const [session, quota] = await Promise.all([tx.get(sessionPath), tx.get(quotaPath)]);
    if (!session) throw failure('session_not_found');
    const alreadyRevoked = session.revoked !== false;
    if (!alreadyRevoked) tx.set(sessionPath, { ...session, revoked: true });
    const sessions = Array.isArray(quota?.sessions) ? quota.sessions : null;
    if (sessions) {
      const kept = sessions.filter((entry) => !(entry?.workspaceId === workspaceId && entry.sessionId === sessionId));
      if (kept.length !== sessions.length) tx.set(quotaPath, { ...quota, sessions: kept });
    }
    return { lane, sessionId, revoked: true, alreadyRevoked };
  });
}

export async function resetDeviceQuota({ store, ownerId, lane }) {
  const role = roleByLane.get(lane);
  if (!role || !id(ownerId)) throw failure('invalid_session_arguments');
  const quotaPath = deviceQuotaPath(ownerId, role);
  return store.runTransaction(async (tx) => {
    await tx.get(quotaPath);
    tx.delete(quotaPath);
    return { lane, reset: true };
  });
}

export function parseSessionArguments(argv) {
  const values = {};
  const names = new Map([['--owner', 'ownerId'], ['--workspace', 'workspaceId'], ['--lane', 'lane'], ['--session', 'sessionId']]);
  let reset = false;
  for (let index = 0; index < argv.length; index++) {
    if (argv[index] === '--reset-quota' && !reset) { reset = true; continue; }
    const name = names.get(argv[index]);
    if (!name || Object.hasOwn(values, name) || typeof argv[index + 1] !== 'string') throw failure('invalid_session_arguments');
    values[name] = argv[++index];
  }
  if (!roleByLane.has(values.lane) || !id(values.ownerId)) throw failure('invalid_session_arguments');
  if (reset) {
    if (Object.keys(values).length !== 2) throw failure('invalid_session_arguments');
    return { action: 'reset_quota', ownerId: values.ownerId, lane: values.lane };
  }
  if (Object.keys(values).length !== 4 || !id(values.workspaceId) || !id(values.sessionId)) throw failure('invalid_session_arguments');
  return { action: 'revoke', ...values };
}

export async function runSessionTool({ argv, env = process.env, open = openProductionFirestore, write }) {
  const { action, ...request } = parseSessionArguments(argv);
  const firestore = await open({ projectId: env.MEMOED_FIREBASE_PROJECT_ID, credentialsFile: env.GOOGLE_APPLICATION_CREDENTIALS, env });
  try {
    const result = action === 'revoke' ? await revokeDeviceSession({ store: firestore.store, ...request })
      : await resetDeviceQuota({ store: firestore.store, ...request });
    write(JSON.stringify(result) + '\n');
    return result;
  } finally { await firestore.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  runSessionTool({ argv: process.argv.slice(2), write: (text) => process.stdout.write(text) }).catch((error) => {
    const code = typeof error?.code === 'string' && /^[A-Za-z0-9_]{1,64}$/u.test(error.code) ? error.code : 'session_tool_failed';
    process.stderr.write(JSON.stringify({ event: 'session_tool_failed', code }) + '\n');
    process.exitCode = 1;
  });
}
