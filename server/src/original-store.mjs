// Protected on-disk storage for selected Sync originals (no Cloud Storage).
// Layout under the configured root, every segment a SHA-256 of its inputs:
//   <root>/<owner>/<workspace>/<source>/<source version>/<scope>/<content sha256>
// so files are isolated by account and source, no client text reaches a path,
// and a source correction or tombstone removes every other version at once.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { constants, access, lstat, mkdir, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';

export const maxOriginalBytes = 100 * 1024 * 1024;
const hex = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const id = (value) => typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^A-Za-z0-9._:-]/u.test(value);

function failure(code) {
  return Object.assign(new Error(code), { code });
}

export function versionKey(version) {
  const { rowRevision, contentRevision, sourceEpoch } = version ?? {};
  if (![rowRevision, contentRevision, sourceEpoch].every((part) => Number.isSafeInteger(part) && part > 0)) {
    throw failure('invalid_request');
  }
  return [rowRevision, contentRevision, sourceEpoch].join('.');
}

export async function createOriginalStore({ root }) {
  if (typeof root !== 'string' || !isAbsolute(root)) throw failure('invalid_original_store');
  try {
    const status = await lstat(root);
    if (!status.isDirectory() || (status.mode & 0o022) !== 0) throw new Error('mode');
    await access(root, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch { throw failure('invalid_original_store'); }

  // Every path is built from hashes and then checked to stay under root.
  function inside(...segments) {
    const path = join(root, ...segments);
    const rel = relative(root, path);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).some((part) => !/^[0-9a-f]{64}$/u.test(part))) {
      throw failure('invalid_request');
    }
    return path;
  }
  function sourceDirectory({ ownerId, workspaceId, sourceId }) {
    if (!id(ownerId) || !id(workspaceId) || !id(sourceId)) throw failure('invalid_request');
    return inside(hex(['owner', ownerId]), hex(['workspace', ownerId, workspaceId]), hex(['source', sourceId]));
  }
  function file(target) {
    if (!id(target.scopeId) || !digest(target.sha256)) throw failure('invalid_request');
    const directory = join(sourceDirectory(target), hex(['version', versionKey(target.version)]), hex(['scope', target.scopeId]));
    return { directory: inside(relative(root, directory)), path: inside(relative(root, directory), target.sha256) };
  }
  async function children(directory) {
    try { return await readdir(directory); } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }

  return {
    root,
    // Streams exactly `bytes` bytes whose SHA-256 is `sha256` into place.
    // Partial, oversized or mismatched bodies leave nothing behind.
    async write(target, body, { bytes }) {
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxOriginalBytes) throw failure('invalid_request');
      const { directory, path } = file(target);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, '.upload-' + randomBytes(16).toString('hex'));
      const hash = createHash('sha256');
      let received = 0;
      const handle = await open(temporary, 'wx', 0o600);
      try {
        for await (const chunk of body) {
          received += chunk.length;
          if (received > bytes) throw failure('sync_original_mismatch');
          hash.update(chunk);
          await handle.write(chunk);
        }
        if (received !== bytes || hash.digest('hex') !== target.sha256) throw failure('sync_original_mismatch');
        await handle.sync();
        await handle.close();
        await rename(temporary, path);
        return { path, bytes: received };
      } catch (error) {
        await handle.close().catch(() => {});
        await rm(temporary, { force: true });
        throw error;
      }
    },
    async read(target, { bytes }) {
      const { path } = file(target);
      let status;
      try { status = await stat(path); } catch { throw failure('sync_original_unavailable'); }
      if (!status.isFile() || status.size !== bytes) throw failure('sync_original_unavailable');
      return { size: status.size, stream: createReadStream(path) };
    },
    async remove(target) {
      await rm(file(target).path, { force: true });
    },
    // Removes one scope's copies of a source in every version.
    async removeScope(target) {
      if (!id(target.scopeId)) throw failure('invalid_request');
      const directory = sourceDirectory(target);
      const scope = hex(['scope', target.scopeId]);
      for (const version of await children(directory)) {
        await rm(inside(relative(root, directory), version, scope), { recursive: true, force: true });
      }
    },
    // Keeps only `keep` (a source version, or null to remove the source entirely).
    async retainSource(target, keep) {
      const directory = sourceDirectory(target);
      const kept = keep === null ? null : hex(['version', versionKey(keep)]);
      for (const version of await children(directory)) {
        if (version !== kept) await rm(inside(relative(root, directory), version), { recursive: true, force: true });
      }
    },
  };
}
