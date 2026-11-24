import { verifyServerCapability } from '../authority/capability-wire.mjs';
import { readRelayDispatch, workspacePaths } from './authority.mjs';

const lifetimeMs = 5 * 60_000;
const batchSize = 32;
const closed = { state: 'closed' };
const noDispatch = { dispatch: false };
const operations = {
  mailbox_post: { role: 'requester', fields: ['capability', 'envelope'] },
  mailbox_peek: { role: 'companion', fields: [] },
  mailbox_admit: { role: 'companion', fields: ['nonce'] },
  mailbox_return: { role: 'companion', fields: ['nonce', 'envelope'] },
  mailbox_watch: { role: 'companion', fields: ['nonce'] },
  mailbox_poll: { role: 'requester', fields: ['nonce'] },
  mailbox_accept: { role: 'requester', fields: ['nonce'] },
  mailbox_cancel: { role: 'requester', fields: ['nonce'] },
};

function requireMailbox(ok, code = 'invalid_request') {
  if (!ok) throw Object.assign(new Error(code), { code });
}

function exact(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === fields.length
    && fields.every((key) => Object.hasOwn(value, key));
}

function inBytes(value, min, max) {
  if (typeof value !== 'string' || value.length > Math.ceil(max * 4 / 3) || /[^A-Za-z0-9_-]/u.test(value)) return false;
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length >= min && decoded.length <= max && decoded.toString('base64url') === value;
}

function box(envelope) {
  requireMailbox(exact(envelope, ['version', 'iv', 'ciphertext']) && envelope.version === 1
    && inBytes(envelope.iv, 12, 12) && inBytes(envelope.ciphertext, 17, 44 * 1024));
  return envelope;
}

function slot(key, companionSessionId) {
  return key('relayMailbox', companionSessionId);
}

export function createMailboxRoutes({ store, keys, clock = Date.now, readAuthority }) {
  async function post(actor, key, command) {
    const { capability, envelope } = command;
    requireMailbox(capability?.context === 'windows_runtime' && capability.requestedMode !== 'only_on_device'
      && await verifyServerCapability(capability, keys, { ...capability, ownerId: actor.ownerId,
        workspaceId: actor.workspaceId, requesterId: actor.requesterId, requesterSessionId: actor.requesterSessionId }, clock()), 'authority_denied');
    const path = slot(key, capability.companionSessionId);
    return store.runTransaction(async (tx) => {
      const prior = await tx.get(path);
      const binding = await readAuthority(tx, key, actor, capability);
      if (!binding || binding.record.mailboxPosted === true || binding.record.mailboxCancelled === true) return closed;
      const now = await readRelayDispatch(tx, key, capability, binding, clock);
      if (now === null) return closed;
      if (prior && now < prior.expiresAtMs) return { state: 'busy' };
      const expiresAtMs = Math.min(now + lifetimeMs, binding.liveUntilMs, capability.deadlineMs);
      tx.set(path, { state: 'queued', expiresAtMs, capability, envelope });
      tx.set(binding.nonceKey, { ...binding.record, mailboxPosted: true, mailboxExpiresAtMs: expiresAtMs });
      return { state: 'queued', expiresAtMs };
    });
  }

  async function access(actor, key, { operation, nonce, envelope }) {
    return store.runTransaction(async (tx) => {
      const companion = actor.role === 'companion';
      const session = companion ? await tx.get(key('companionSessions', actor.companionSessionId)) : null;
      const pair = await tx.get(key('relayPairs', companion ? session?.requesterSessionId ?? '' : actor.requesterSessionId));
      requireMailbox(pair && !pair.revoked && pair.context === 'windows_runtime' && pair.requesterId === actor.requesterId
        && (companion ? pair.companionSessionId === actor.companionSessionId && pair.companionGeneration === actor.generation
          : pair.generation === actor.generation), 'authority_denied');
      const path = slot(key, pair.companionSessionId);
      const packet = await tx.get(path);
      if (operation === 'mailbox_cancel') {
        const nonceKey = key('relayNonces', nonce);
        const record = await tx.get(nonceKey);
        if (record?.requesterSessionId === actor.requesterSessionId && record.requesterGeneration === actor.generation) {
          if (!record.mailboxCancelled) tx.set(nonceKey, { ...record, mailboxCancelled: true });
          if (packet?.capability.nonce === nonce) tx.delete(path);
        }
        return closed;
      }
      const denied = operation === 'mailbox_admit' ? noDispatch : closed;
      if (!packet || (operation !== 'mailbox_peek' && packet.capability.nonce !== nonce)) return denied;
      const binding = await readAuthority(tx, key, actor, packet.capability);
      const now = clock();
      if (!binding || !Number.isSafeInteger(now) || now < packet.capability.issuedAtMs
        || now >= Math.min(packet.expiresAtMs, binding.liveUntilMs)
        || (packet.state === 'queued' && now >= packet.capability.expiresAtMs)) {
        tx.delete(path);
        return denied;
      }
      switch (operation) {
        case 'mailbox_peek':
          return packet.state === 'queued' ? { state: 'queued', capability: packet.capability, envelope: packet.envelope } : closed;
        case 'mailbox_admit': {
          if (packet.state !== 'queued') return noDispatch;
          const admittedAt = await readRelayDispatch(tx, key, packet.capability, binding, clock);
          if (admittedAt === null || admittedAt >= packet.expiresAtMs) return noDispatch;
          tx.set(binding.nonceKey, { ...binding.record, usedAtMs: admittedAt });
          if (binding.questionGrant && !binding.questionGrant.admitted)
            tx.set(key('windowsQuestionScopes', packet.capability.runId), { ...binding.questionGrant, admitted: true });
          const { envelope: _request, ...metadata } = packet;
          tx.set(path, { ...metadata, state: 'admitted' });
          return { dispatch: true, observedAtMs: admittedAt, nonce };
        }
        case 'mailbox_return':
          if (packet.state !== 'admitted' || binding.record.usedAtMs === null) return closed;
          tx.set(path, { ...packet, state: 'ready', envelope });
          return { state: 'ready' };
        case 'mailbox_poll': case 'mailbox_watch':
          return { state: packet.state };
        case 'mailbox_accept':
          if (packet.state !== 'ready') return { state: packet.state };
          tx.set(binding.nonceKey, { ...binding.record, mailboxAcceptedAtMs: now });
          tx.delete(path);
          return { state: 'accepted', envelope: packet.envelope };
      }
    });
  }

  return new Map(Object.entries(operations).map(([operation, { role, fields }]) => [operation, {
    async execute(actor, input) {
      const command = structuredClone(input);
      requireMailbox(exact(command, ['operation', 'workspaceId', ...fields]) && command.operation === operation);
      requireMailbox(actor.role === role && actor.workspaceId === command.workspaceId, 'authority_denied');
      if (fields.includes('nonce')) requireMailbox(inBytes(command.nonce, 32, 32));
      if (fields.includes('envelope')) box(command.envelope);
      const key = workspacePaths(actor.ownerId, command.workspaceId);
      return operation === 'mailbox_post' ? post(actor, key, command) : access(actor, key, command);
    },
  }]));
}

export async function purgeMailboxes(store, clock = Date.now) {
  const now = clock();
  if (!Number.isSafeInteger(now) || now < 0) throw new Error('invalid_clock');
  const candidates = await store.expiredMailboxes(now, batchSize);
  const removed = await Promise.all(candidates.map((path) => store.runTransaction(async (tx) => {
    const packet = await tx.get(path);
    if (!packet || packet.expiresAtMs > now) return 0;
    tx.delete(path);
    return 1;
  })));
  return removed.reduce((total, count) => total + count, 0);
}
