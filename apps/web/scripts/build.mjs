// Reproducible static build for Memoed Web (apps/web -> apps/web/dist).
// Emits ONLY the explicit allowlist in manifest.mjs and enforces structural asset/link/hygiene invariants.

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEMO_CORPUS, DEPLOY_MANIFEST, DIST_DIR, JUDGE_CLOUD_ENABLED, JUDGE_PACKAGE, JUDGE_PACKAGE_OUT, REPO_ROOT } from './manifest.mjs';
import { assetRoot, validateCorpus } from './collect-demo-corpus.mjs';
import { bundleDemoAi, bundleGoalSender } from '../../companion/bundle-demo.mjs';
import { JUDGE_EXTENSION_ID, JUDGE_EXTENSION_VERSION } from '../src/workspace/chrome-setup.js';
import { CARMEL_GUIDE_PREVIEW } from '../src/workspace/data.js';

const judgeOrigin = process.env.MEMOED_JUDGE_WORKSPACE_ORIGIN ?? 'https://memoed.app';

const TEXT_EXTENSIONS = new Set(['.html', '.css', '.js', '.mjs', '.json', '.svg']);

const PORTABILITY_AND_SECURITY_RULES = [
  { label: 'local filesystem path', re: /(?:\/(?:Users|home)\/[^\s"'`]+|[A-Za-z]:\\Users\\[^\s"'`]+)/ },
  { label: 'file URI', re: /file:\/\//i },
  { label: 'parent-traversal asset path', re: /\.\.\/(?:public|assets|workspace\.html)|\.\.\/\.\.\// },
  { label: 'unapproved cloud backend endpoint', re: /firebaseapp\.com|firebaseio\.com|firestore\.googleapis\.com|identitytoolkit\.googleapis\.com|generativelanguage\.googleapis\.com/i },
  { label: 'embedded key or credential', re: /-----BEGIN [A-Z ]+ PRIVATE KEY-----|\bAIza[0-9A-Za-z_-]{20,}\b|\bsk_[A-Za-z0-9]{16,}\b/ },
];

const EXTERNAL_NETWORK_RULES = [
  { label: 'external resource tag', re: /<(?:script|link|img|audio|video|source)\b[^>]+(?:src|href)\s*=\s*["']https?:\/\//i },
  { label: 'external fetch call', re: /\bfetch\s*\(\s*["'`]https?:\/\//i },
];

function walkFiles(rootDir, baseDir = rootDir) {
  const out = [];
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, baseDir));
    } else if (entry.isFile()) {
      out.push(path.relative(baseDir, full).split(path.sep).join('/'));
    }
  }
  return out.sort();
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function parseWavDurationSeconds(buf) {
  if (buf.length < 44 || buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WAVE') {
    throw new Error('Not a valid RIFF/WAVE file.');
  }
  let offset = 12;
  let byteRate = 0;
  let dataBytes = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString('ascii');
    const size = buf.readUInt32LE(offset + 4);
    const dataStart = offset + 8;
    if (id === 'fmt ' && size >= 16 && dataStart + 16 <= buf.length) {
      byteRate = buf.readUInt32LE(dataStart + 8);
    } else if (id === 'data') {
      dataBytes = size;
    }
    offset = dataStart + size + (size % 2);
  }
  if (byteRate <= 0 || dataBytes <= 0) {
    throw new Error('WAV missing valid fmt byteRate or data chunk.');
  }
  return dataBytes / byteRate;
}

function normalizeWords(str) {
  return String(str)
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function validateAudioCueConsistency(distDir, errors) {
  const wavPath = path.join(distDir, 'assets/audio/gangmun-voice.wav');
  const cuesPath = path.join(distDir, 'assets/audio/gangmun-cues.json');
  if (!fs.existsSync(wavPath) || !fs.existsSync(cuesPath)) return;

  let measuredDuration = null;
  try {
    measuredDuration = parseWavDurationSeconds(fs.readFileSync(wavPath));
  } catch (err) {
    errors.push(`assets/audio/gangmun-voice.wav: ${err.message}`);
    return;
  }

  let cues;
  try {
    cues = JSON.parse(fs.readFileSync(cuesPath, 'utf8'));
  } catch (err) {
    errors.push(`assets/audio/gangmun-cues.json: JSON parse failed (${err.message})`);
    return;
  }

  if (typeof cues.transcript !== 'string' || !cues.transcript.trim()) {
    errors.push('assets/audio/gangmun-cues.json: missing non-empty transcript.');
  }
  if (typeof cues.duration !== 'number' || !Number.isFinite(cues.duration) || cues.duration <= 0) {
    errors.push('assets/audio/gangmun-cues.json: duration must be a positive finite number.');
  } else if (Math.abs(cues.duration - measuredDuration) > 0.15) {
    errors.push(
      `Audio/cue duration drift: cues.duration=${cues.duration}s vs WAV=${measuredDuration.toFixed(3)}s (> 0.15s tolerance).`
    );
  }

  if (!Array.isArray(cues.words) || cues.words.length === 0) {
    errors.push('assets/audio/gangmun-cues.json: words must be a non-empty array.');
  } else {
    let prevStart = -1;
    const maxEnd = (Number.isFinite(cues.duration) ? cues.duration : measuredDuration) + 0.05;
    for (let i = 0; i < cues.words.length; i++) {
      const w = cues.words[i];
      if (!w || typeof w.text !== 'string' || !w.text.trim()) {
        errors.push(`assets/audio/gangmun-cues.json: words[${i}] missing text.`);
        continue;
      }
      if (
        typeof w.start !== 'number' ||
        typeof w.end !== 'number' ||
        !Number.isFinite(w.start) ||
        !Number.isFinite(w.end) ||
        w.start < 0 ||
        w.end < w.start ||
        w.end > maxEnd
      ) {
        errors.push(`assets/audio/gangmun-cues.json: words[${i}] ("${w.text}") has out-of-range timing [${w.start}, ${w.end}].`);
      }
      if (w.start < prevStart) {
        errors.push(`assets/audio/gangmun-cues.json: words[${i}] start (${w.start}) precedes previous word (${prevStart}).`);
      }
      prevStart = w.start;
    }

    if (typeof cues.transcript === 'string' && cues.transcript.trim()) {
      const transcriptTokens = normalizeWords(cues.transcript);
      const cueTokens = cues.words.map((w) => String(w?.text || '').trim());
      if (JSON.stringify(transcriptTokens) !== JSON.stringify(cueTokens)) {
        errors.push('assets/audio/gangmun-cues.json: words[].text sequence does not match transcript tokens.');
      }
    }
  }

  if (!Array.isArray(cues.peaks) || cues.peaks.length < 16) {
    errors.push('assets/audio/gangmun-cues.json: peaks must contain at least 16 envelope samples.');
  } else {
    const badPeak = cues.peaks.find((p) => typeof p !== 'number' || !Number.isFinite(p) || p < 0 || p > 1);
    if (badPeak !== undefined) {
      errors.push(`assets/audio/gangmun-cues.json: peak value out of [0, 1] range (${badPeak}).`);
    }
  }
}

function resolveDistPath(urlPath, ownerRelPath) {
  const clean = urlPath.split('#')[0].split('?')[0];
  if (!clean || clean.startsWith('data:') || clean.startsWith('mailto:') || clean.startsWith('tel:')) {
    return null;
  }
  if (/^https?:\/\//i.test(clean)) return null;

  let normalized;
  if (clean.startsWith('/')) {
    normalized = clean.slice(1);
  } else {
    const ownerDir = path.posix.dirname(ownerRelPath);
    normalized = path.posix.normalize(path.posix.join(ownerDir === '.' ? '' : ownerDir, clean));
  }

  if (normalized === '' || normalized === '.') return 'index.html';
  if (normalized.endsWith('/')) return `${normalized}index.html`;
  return normalized;
}

function extractLocalReferences(relPath, text) {
  const refs = new Set();
  const ext = path.extname(relPath).toLowerCase();

  if (ext === '.html') {
    for (const m of text.matchAll(/\b(?:href|src|poster|data-audio-src|data-cues-src)\s*=\s*["']([^"']+)["']/gi)) {
      const val = m[1].trim();
      if (!val.startsWith('#')) refs.add(val);
    }
  } else if (ext === '.js' || ext === '.mjs') {
    for (const m of text.matchAll(/\bimport\s+(?:[^'"]+?\s+from\s+)?["'](\.[^"']+|\/[^"']+)["']/g)) {
      refs.add(m[1].trim());
    }
    for (const m of text.matchAll(/["'](\/(?:assets|media|workspace|favicon\.svg)[^"'`\s]*)["']/g)) {
      refs.add(m[1].trim());
    }
  } else if (ext === '.css') {
    for (const m of text.matchAll(/url\(\s*["']?([^"')]+)["']?\s*\)/gi)) {
      refs.add(m[1].trim());
    }
  }

  return [...refs];
}

export function validateDist(distDir = DIST_DIR) {
  const errors = [];
  const expected = DEPLOY_MANIFEST.map((item) => item.out).sort();
  const actual = walkFiles(distDir);

  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    const missing = expected.filter((f) => !actual.includes(f));
    const unexpected = actual.filter((f) => !expected.includes(f));
    if (missing.length) errors.push(`Missing manifest files in dist: ${missing.join(', ')}`);
    if (unexpected.length) errors.push(`Unexpected files in dist: ${unexpected.join(', ')}`);
  }

  const distSet = new Set(actual);
  validateAudioCueConsistency(distDir, errors);

  for (const relPath of actual) {
    const ext = path.extname(relPath).toLowerCase();
    if (!TEXT_EXTENSIONS.has(ext)) continue;

    const fullPath = path.join(distDir, relPath);
    const text = fs.readFileSync(fullPath, 'utf8');
    const cloudPage = ['workspace/companion/cloud/index.html', 'workspace/companion/cloud/main.js'].includes(relPath);

    for (const rule of PORTABILITY_AND_SECURITY_RULES) {
      // The pinned SDK contains cloud endpoint constants even in ONLY_ON_DEVICE.
      if ((cloudPage || ['demo/device-ai.js', 'workspace/companion/local/main.js'].includes(relPath))
        && rule.label === 'unapproved cloud backend endpoint') continue;
      // The web SDK needs its public Firebase app API key in this one bundle.
      const scanned = cloudPage && rule.label === 'embedded key or credential'
        ? text.replace(/\bAIza[0-9A-Za-z_-]{35}\b/g, '') : text;
      const inspect = cloudPage && rule.label === 'parent-traversal asset path'
        ? scanned.replace(/^\/\/ (?:\.\.\/)+[\w/.-]+$/gm, '') : scanned;
      const match = inspect.match(rule.re);
      if (match) {
        errors.push(`[hygiene] ${relPath}: disallowed ${rule.label} matched "${match[0]}"`);
      }
    }
    for (const rule of EXTERNAL_NETWORK_RULES) {
      const match = text.match(rule.re);
      if (match) {
        errors.push(`[network] ${relPath}: disallowed ${rule.label} matched "${match[0]}"`);
      }
    }

    const refs = extractLocalReferences(relPath, text);
    for (const ref of refs) {
      const target = resolveDistPath(ref, relPath);
      if (!target) continue;
      if (!distSet.has(target) && (path.extname(target) || !distSet.has(target + '.html'))) {
        errors.push(`[broken-ref] ${relPath}: "${ref}" resolved to "${target}", which does not exist in dist`);
      }
    }
  }

  if (errors.length > 0) {
    const err = new Error(`Dist validation failed (${errors.length} issue${errors.length === 1 ? '' : 's'}):\n- ${errors.join('\n- ')}`);
    err.validationErrors = errors;
    throw err;
  }

  return actual;
}

export async function buildWeb({ quiet = false } = {}) {
  validateCorpus(DEMO_CORPUS, path.join(assetRoot, 'originals'));
  if (process.env.MEMOED_JUDGE_RELEASE === '1' && (!JUDGE_PACKAGE || !JUDGE_CLOUD_ENABLED || judgeOrigin !== 'https://memoed.app')) {
    throw new Error('Judge release requires the verified Chrome ZIP and production Firebase Cloud configuration');
  }
  if (JUDGE_PACKAGE) {
    execFileSync('python3', [path.join(REPO_ROOT, 'scripts', 'package_chrome.py'), JUDGE_PACKAGE,
      '--verify', judgeOrigin, JUDGE_EXTENSION_VERSION, JUDGE_EXTENSION_ID], { stdio: 'inherit' });
  }
  if (JUDGE_CLOUD_ENABLED) {
    if (process.env.MEMOED_APPCHECK_DEBUG === '1') throw new Error('Judge cloud requires production App Check');
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'apps', 'companion', 'build.mjs')], {
      env: { ...process.env, MEMOED_CHROME_EXTENSION_ID: JUDGE_EXTENSION_ID, MEMOED_JUDGE_WORKSPACE_ORIGIN: judgeOrigin },
      stdio: quiet ? 'pipe' : 'inherit',
    });
  }
  const missingInputs = DEPLOY_MANIFEST.filter((item) => !fs.existsSync(item.src));
  if (missingInputs.length > 0) {
    throw new Error(
      `Missing required source file(s):\n${missingInputs.map((m) => `- ${m.src} (for ${m.out})`).join('\n')}`
    );
  }

  fs.rmSync(DIST_DIR, { recursive: true, force: true });
  fs.mkdirSync(DIST_DIR, { recursive: true });

  const records = [];
  let totalBytes = 0;
  const sourceGuide = fs.readFileSync(DEPLOY_MANIFEST.find(item => item.out === 'samples/carmel-guide.html').src, 'utf8');
  if (/<p>([^<]+)<\/p>/.exec(sourceGuide)?.[1] !== CARMEL_GUIDE_PREVIEW.excerpt) {
    throw new Error('Carmel guide preview must match the source paragraph');
  }

  for (const item of DEPLOY_MANIFEST) {
    let buf;
    if (item.group === 'demo-sdk') buf = await bundleDemoAi(item.src);
    else if (item.group === 'goal-sender') buf = await bundleGoalSender(item.src);
    else if (item.group === 'judge-local-sdk') buf = await bundleDemoAi(item.src, {
      MEMOED_CHROME_EXTENSION_ORIGIN: JSON.stringify('chrome-extension://' + JUDGE_EXTENSION_ID),
      MEMOED_JUDGE_WORKSPACE_ORIGIN: JSON.stringify(judgeOrigin),
      MEMOED_LOCAL_FIREBASE_CONFIG: JSON.stringify({ apiKey: 'local-only', appId: 'memoed-judge-local', projectId: 'memoed-judge-local' }),
      MEMOED_KOREAN_ON_DEVICE: 'false',
    });
    else if (item.group === 'workspace-html') {
      const capabilities = (JUDGE_CLOUD_ENABLED ? ' data-judge-cloud="/workspace/companion/cloud/"' : '') + (JUDGE_PACKAGE ? ' data-judge-package' : '');
      let html = fs.readFileSync(item.src, 'utf8').replace('<html lang="en">', `<html lang="en"${capabilities}>`);
      if (JUDGE_PACKAGE) html = html.replace('id="judge-download"', `id="judge-download" href="/${JUDGE_PACKAGE_OUT}"`);
      buf = Buffer.from(html);
    }
    else if (item.group === 'judge-cloud-html') buf = Buffer.from(fs.readFileSync(item.src, 'utf8')
      .replace('/companion.css', '/workspace/companion/companion.css'));
    else if (item.group === 'judge-local-html') buf = Buffer.from(fs.readFileSync(item.src, 'utf8')
      .replace('/companion.css', '/workspace/companion/companion.css')
      .replace('in the Memoed side panel', 'in Memoed'));
    else buf = fs.readFileSync(item.src);
    if (buf.byteLength === 0) {
      throw new Error(`Empty source file disallowed: ${item.src}`);
    }
    const dest = path.join(DIST_DIR, item.out);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    const hash = sha256Buffer(buf);
    if (item.group === 'judge-package' && (!/^[a-f0-9]{64}$/.test(process.env.MEMOED_JUDGE_PACKAGE_SHA256 ?? '')
      || hash !== process.env.MEMOED_JUDGE_PACKAGE_SHA256 || buf.readUInt32LE(0) !== 0x04034b50)) {
      throw new Error('Judge Chrome ZIP does not match its required SHA-256');
    }
    totalBytes += buf.byteLength;
    records.push({ out: item.out, group: item.group, bytes: buf.byteLength, sha256: hash });
  }

  validateDist(DIST_DIR);

  records.sort((a, b) => a.out.localeCompare(b.out));
  const combinedHash = sha256Buffer(
    Buffer.from(records.map((r) => `${r.out}:${r.sha256}`).join('\n'), 'utf8')
  );

  if (!quiet) {
    console.log(`Built apps/web/dist (${records.length} files, ${(totalBytes / 1024).toFixed(1)} KiB)`);
    console.log(`Combined manifest SHA-256: ${combinedHash}`);
    for (const r of records) {
      console.log(`  [${r.group.padEnd(14)}] ${r.out.padEnd(36)} ${String(r.bytes).padStart(7)} B  ${r.sha256.slice(0, 12)}`);
    }
  }

  return { distDir: DIST_DIR, files: records, totalBytes, combinedHash };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildWeb();
}
