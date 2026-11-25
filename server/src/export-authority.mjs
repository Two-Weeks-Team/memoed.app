// Operator export of device question runs for route acceptance (memoed-authority-export/v1).
//   node src/export-authority.mjs --owner <uid> --workspace <id> --packet <packet_id> \
//     --from <ISO UTC> --to <ISO UTC> > authority-export.json
// Reads MEMOED_FIREBASE_PROJECT_ID and GOOGLE_APPLICATION_CREDENTIALS. Read-only: it lists
// one account workspace's questionEvents and writes the JSON to stdout. Errors name a code only.
import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';

import { openProductionFirestore } from './auth.mjs';
import { exportQuestionEvents } from './question-events.mjs';

const options = new Map([['--owner', 'ownerId'], ['--workspace', 'workspaceId'], ['--packet', 'packetId'],
  ['--from', 'windowStart'], ['--to', 'windowEnd']]);

export function parseExportArguments(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 2) {
    const name = options.get(argv[index]);
    if (!name || Object.hasOwn(parsed, name) || typeof argv[index + 1] !== 'string') {
      throw Object.assign(new Error('invalid_export_arguments'), { code: 'invalid_export_arguments' });
    }
    parsed[name] = argv[index + 1];
  }
  if (Object.keys(parsed).length !== options.size) {
    throw Object.assign(new Error('invalid_export_arguments'), { code: 'invalid_export_arguments' });
  }
  return parsed;
}

export async function runExport({ argv, env = process.env, open = openProductionFirestore, write }) {
  const request = parseExportArguments(argv);
  const firestore = await open({ projectId: env.MEMOED_FIREBASE_PROJECT_ID, credentialsFile: env.GOOGLE_APPLICATION_CREDENTIALS, env });
  try {
    const exported = await exportQuestionEvents({ store: firestore.store, ...request });
    write(JSON.stringify(exported, null, 2) + '\n');
    return exported.events.length;
  } finally { await firestore.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  runExport({ argv: process.argv.slice(2), write: (text) => process.stdout.write(text) }).catch((error) => {
    const code = typeof error?.code === 'string' && /^[A-Za-z0-9_]{1,64}$/u.test(error.code) ? error.code : 'export_failed';
    process.stderr.write(JSON.stringify({ event: 'export_failed', code }) + '\n');
    process.exitCode = 1;
  });
}
