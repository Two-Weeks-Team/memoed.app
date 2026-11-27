import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import { createAuthority } from './authority.mjs';

const maxCatalogBytes = 262_144;
const policyFields = new Set([
  'id', 'digest', 'attempts', 'cloudAttempts', 'workflow', 'task',
  'countTokens', 'capturePolicyId', 'relay', 'windowsQuestion', 'androidQuestion', 'iosQuestion', 'webQuestion', 'androidHybrid',
]);

function invalid(reason) {
  return Object.assign(new Error('invalid_policy_catalog'), { code: 'invalid_policy_catalog', reason });
}

// Loads the server-approved, version-pinned policy catalog (plan §12.1). The
// operator pins the exact file bytes with their SHA-256, so a changed file
// refuses to start instead of silently changing W, tasks or digests.
// Lanes the production entrypoint does not serve are refused: Windows question
// policies (deferred to GTM) and relay transports (relay provisioning is closed).
export function loadPolicyCatalog({ file, sha256 }) {
  if (typeof file !== 'string' || !isAbsolute(file)) throw invalid('path');
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(sha256)) throw invalid('sha256');
  let bytes;
  try {
    const status = statSync(file);
    if (!status.isFile() || status.size === 0 || status.size > maxCatalogBytes) throw new Error('size');
    bytes = readFileSync(file);
  } catch { throw invalid('unreadable'); }
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== sha256) throw invalid('sha256_mismatch');
  let catalog;
  try { catalog = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw invalid('json'); }
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)
    || Object.keys(catalog).length !== 2 || catalog.schemaVersion !== 1 || !Array.isArray(catalog.policies)
    || catalog.policies.length === 0 || catalog.policies.length > 256) throw invalid('shape');
  for (const policy of catalog.policies) {
    if (!policy || typeof policy !== 'object' || Array.isArray(policy)
      || !Object.keys(policy).every((field) => policyFields.has(field))) throw invalid('policy_fields');
    for (const flag of ['countTokens', 'windowsQuestion', 'androidQuestion', 'iosQuestion', 'webQuestion', 'androidHybrid']) {
      if (Object.hasOwn(policy, flag) && typeof policy[flag] !== 'boolean') throw invalid('policy_fields');
    }
    if (policy.windowsQuestion === true) throw invalid('windows_question_disabled');
    if (Object.hasOwn(policy, 'relay')) throw invalid('relay_disabled');
  }
  try {
    // createAuthority is the single source of policy validation. Construction
    // does not touch the store.
    createAuthority({ store: {}, policies: catalog.policies });
  } catch { throw invalid('policy_rejected'); }
  return { policies: catalog.policies, sha256: actual };
}
