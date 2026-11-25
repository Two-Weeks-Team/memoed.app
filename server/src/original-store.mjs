// Protected on-disk storage for selected Sync originals (no Cloud Storage).
// Layout under the configured root, every segment a SHA-256 of its inputs:
//   <root>/<owner>/<workspace>/<source>/<source version>/<scope>/<content sha256>
// so files are isolated by account and source, no client text reaches a path,
// and a source correction or tombstone removes every other version at once.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { constants, access, lstat, mkdir, readdir, rename, rm, stat, statfs } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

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

// minFreeBytes: uploads are refused when the filesystem would keep less than this free.
export async function createOriginalStore({ root, minFreeBytes = 0, statfsImpl = statfs }) {
  if (!Number.isSafeInteger(minFreeBytes) || minFreeBytes < 0) throw failure('invalid_original_store');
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
  // Depth-first walk that skips entries that vanish or cannot be read (ENOENT, EACCES, EPERM).
  async function walk(directory, visit) {
    let entries;
    try { entries = await readdir(directory); }
    catch (error) { if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return; throw error; }
    for (const entry of entries) {
      const path = join(directory, entry);
      let status;
      try { status = await lstat(path); }
      catch (error) { if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) continue; throw error; }
      if (status.isDirectory()) await walk(path, visit);
      else if (status.isFile()) await visit(path, status, entry);
    }
  }

  return {
    root,
    // Streams exactly `bytes` bytes whose SHA-256 is `sha256` into place.
    // Partial, oversized or mismatched bodies leave nothing behind.
    // idleMs: longest pause between body chunks; minBytesPerSecond: the whole body
    // must arrive within idleMs + bytes / minBytesPerSecond. Either ends in upload_too_slow.
    // Free-space floor and target directory, done before the body is read.
    async prepare(target, { bytes }) {
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxOriginalBytes) throw failure('invalid_request');
      const { directory } = file(target);
      let space;
      try { space = await statfsImpl(root); } catch { throw failure('sync_storage_unavailable'); }
      if (!(Number(space.bavail) * Number(space.bsize) - bytes >= minFreeBytes)) throw failure('sync_storage_unavailable');
      await mkdir(directory, { recursive: true, mode: 0o700 });
    },
    // Returns { path, bytes, existed }: existed is true when an identical file (same
    // content hash, same scope and version) was already in place. skipPrepare: the caller
    // already ran prepare() for this target (the upload route does, before the body).
    async write(target, body, { bytes, idleMs = 30_000, minBytesPerSecond = 262_144, skipPrepare = false }) {
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxOriginalBytes) throw failure('invalid_request');
      const { directory, path } = file(target);
      if (!skipPrepare) await this.prepare(target, { bytes });
      const temporary = join(directory, '.upload-' + randomBytes(16).toString('hex'));
      const hash = createHash('sha256');
      let received = 0;
      let slow = false;
      let idle;
      const meter = new Transform({
        transform(chunk, _encoding, callback) {
          received += chunk.length;
          if (received > bytes) { callback(failure('sync_original_mismatch')); return; }
          hash.update(chunk);
          idle.refresh();
          callback(null, chunk);
        },
      });
      const tooSlow = () => { slow = true; meter.destroy(failure('upload_too_slow')); };
      idle = setTimeout(tooSlow, idleMs);
      const deadline = setTimeout(tooSlow, idleMs + Math.ceil(bytes / minBytesPerSecond) * 1000);
      // Running floor: after the idle allowance, the bytes received so far must keep up
      // with the minimum rate, so a trickle fails early instead of at the overall deadline.
      const started = Date.now();
      const pace = setInterval(() => {
        const elapsed = Date.now() - started;
        if (elapsed > idleMs && received < ((elapsed - idleMs) / 1000) * minBytesPerSecond) tooSlow();
      }, Math.min(1_000, idleMs));
      try {
        await pipeline(body, meter, createWriteStream(temporary, { flags: 'wx', mode: 0o600, flush: true }));
        if (received !== bytes || hash.digest('hex') !== target.sha256) throw failure('sync_original_mismatch');
        // The bytes on disk, not only the bytes seen, must match before the file is published.
        if ((await stat(temporary)).size !== bytes) throw failure('sync_original_mismatch');
        const existed = await stat(path).then((status) => status.isFile(), () => false);
        await rename(temporary, path);
        return { path, bytes: received, existed };
      } catch (error) {
        await rm(temporary, { force: true });
        const code = slow ? 'upload_too_slow'
          : ['sync_original_mismatch', 'upload_aborted'].includes(error.code) ? error.code
            : error.code === 'ENOSPC' ? 'sync_storage_unavailable' : 'invalid_request';
        // received lets the caller tell a near-empty abort from a long one.
        throw Object.assign(failure(code), { received });
      } finally {
        clearTimeout(idle);
        clearTimeout(deadline);
        clearInterval(pace);
      }
    },
    // Total bytes stored for one account (all workspaces).
    async usage(ownerId) {
      if (!id(ownerId)) throw failure('invalid_request');
      let total = 0;
      await walk(inside(hex(['owner', ownerId])), (_path, status) => { total += status.size; });
      return total;
    },
    // Removes upload temporaries older than olderThanMs left by a crashed process.
    // Only owner directories (64-hex names) are visited, so a filesystem's root-owned
    // lost+found or other foreign entries are never read.
    async cleanTemporary(olderThanMs, nowMs = Date.now()) {
      let removed = 0;
      for (const entry of await children(root)) {
        if (!/^[0-9a-f]{64}$/u.test(entry)) continue;
        await walk(join(root, entry), async (path, status, name) => {
          if (name.startsWith('.upload-') && status.mtimeMs < nowMs - olderThanMs) {
            await rm(path, { force: true });
            removed++;
          }
        });
      }
      return removed;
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
