import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const assetRoot = fileURLToPath(new URL('../assets/demo/', import.meta.url));
const cc0 = 'https://creativecommons.org/publicdomain/zero/1.0/';
const museumPolicy = 'https://www.clevelandart.org/open-access';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function demoOriginalName(source) {
  const match = /^\/demo\/originals\/([a-z0-9-]+\.(?:jpg|txt))$/.exec(source.originalPath);
  if (!match) throw new Error(`Invalid demo original path for ${source.id}`);
  return match[1];
}

export function demoSeedRevision({ version, sources, initialPreparation }) {
  return `coastal-${hash(JSON.stringify({ version, sources, initialPreparation })).slice(0, 16)}`;
}

function verifyProvenance(source) {
  if (source.origin !== 'savedWeb' || source.isSynthetic) {
    throw new Error(`Collected media must be a public reference: ${source.id}`);
  }
  if (
    !/^cma-\d+$/.test(source.id) || !source.accession ||
    source.license !== 'CC0-1.0' || source.licenseUrl !== cc0 ||
    source.providerPolicy !== museumPolicy ||
    !['reference', 'photo'].includes(source.kind) ||
    !/^https:\/\/(?:www\.)?clevelandart\.org\/art\//.test(source.sourceUrl) ||
    !/^https:\/\/openaccess-cdn\.clevelandart\.org\//.test(source.sourceImageUrl) ||
    !Number.isFinite(Date.parse(source.acquiredAt))
  ) {
    throw new Error(`Missing or invalid CC0 provenance: ${source.id}`);
  }
}

export function validateCorpus(corpus, originals) {
  if (corpus.version !== 1 || !Array.isArray(corpus.sources) || !Array.isArray(corpus.initialPreparation)) {
    throw new Error('Invalid demo corpus schema');
  }
  const ids = new Set();
  const names = new Set();
  const hashes = new Set();
  const accessions = new Set();
  const types = {};
  let external = 0;
  let synthetic = 0;
  let bytes = 0;
  for (const source of corpus.sources) {
    if (!/^[a-z0-9-]+$/.test(source.id) || ids.has(source.id) || !source.title?.trim() || source.isSample !== true) {
      throw new Error(`Invalid or duplicate demo source: ${source.id}`);
    }
    ids.add(source.id);
    const name = demoOriginalName(source);
    if (names.has(name)) throw new Error(`Duplicate demo file path: ${name}`);
    names.add(name);
    if (source.sourceRole === 'publicReference') {
      verifyProvenance(source);
      if (hashes.has(source.sha256) || accessions.has(source.accession)) {
        throw new Error(`Duplicate external original: ${source.id}`);
      }
      external++;
      hashes.add(source.sha256);
      accessions.add(source.accession);
    } else {
      const expectedOrigin = source.sourceRole === 'syntheticNote' ? 'ownCapture' : 'savedWeb';
      if (
        !['syntheticNote', 'syntheticReading'].includes(source.sourceRole) ||
        source.isSynthetic !== true || source.origin !== expectedOrigin ||
        source.license === 'CC0-1.0' || source.sourceUrl || !name.endsWith('.txt')
      ) {
        throw new Error(`Invalid synthetic source role: ${source.id}`);
      }
      synthetic++;
    }
    const file = join(originals, name);
    if (!existsSync(file) || !lstatSync(file).isFile()) throw new Error(`Missing demo original: ${name}`);
    const data = readFileSync(file);
    if (data.length !== source.bytes || hash(data) !== source.sha256) {
      throw new Error(`Original hash mismatch: ${name}`);
    }
    bytes += data.length;
    types[source.kind] = (types[source.kind] ?? 0) + 1;
  }
  if (external < 100) throw new Error(`Need at least 100 distinct CC0 originals; found ${external}`);
  for (const item of corpus.initialPreparation) {
    if (!ids.has(item.sourceId) || !item.title?.trim()) throw new Error('Invalid initial preparation source');
  }
  if (corpus.seedRevision !== demoSeedRevision(corpus)) throw new Error('Demo seed revision does not match its sources');
  return { external, synthetic, types, bytes };
}

async function recoverMissing(corpus, originals) {
  for (const source of corpus.sources) {
    const file = join(originals, demoOriginalName(source));
    if (existsSync(file)) continue;
    if (source.sourceRole !== 'publicReference') throw new Error(`Missing authored original: ${source.id}`);
    verifyProvenance(source);
    const museumId = source.id.slice(4);
    const details = await fetch(`https://openaccess-api.clevelandart.org/api/artworks/${museumId}?fields=id,accession_number,share_license_status,images,url`);
    if (!details.ok) throw new Error(`Museum metadata unavailable: ${source.id} (${details.status})`);
    const { data } = await details.json();
    if (
      String(data.id) !== museumId || data.accession_number !== source.accession ||
      data.share_license_status !== 'CC0' || data.images?.web?.url !== source.sourceImageUrl
    ) {
      throw new Error(`Museum metadata or rights changed: ${source.id}`);
    }
    const image = await fetch(source.sourceImageUrl, { redirect: 'error' });
    if (!image.ok) throw new Error(`Image unavailable: ${source.id} (${image.status})`);
    const bytes = Buffer.from(await image.arrayBuffer());
    if (bytes.length !== source.bytes || hash(bytes) !== source.sha256) {
      throw new Error(`Original changed at the museum: ${source.id}`);
    }
    writeFileSync(file, bytes, { flag: 'wx' });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const corpus = JSON.parse(readFileSync(join(assetRoot, 'corpus.json'), 'utf8'));
  const originals = join(assetRoot, 'originals');
  if (process.argv.includes('--recover-missing')) await recoverMissing(corpus, originals);
  console.log(JSON.stringify({ seedRevision: corpus.seedRevision, ...validateCorpus(corpus, originals) }, null, 2));
}
