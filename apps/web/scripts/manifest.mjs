// Explicit allowlist manifest for the Memoed static web build (apps/web/dist).
// Every deployed file must be listed here intentionally; bulk directory copies are disallowed.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assetRoot, demoOriginalName } from './collect-demo-corpus.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(APP_ROOT, '..', '..');
export const DIST_DIR = path.join(APP_ROOT, 'dist');
export const DEMO_CORPUS = JSON.parse(readFileSync(path.join(assetRoot, 'corpus.json'), 'utf8'));

export const JUDGE_PACKAGE = process.env.MEMOED_JUDGE_PACKAGE;
export const JUDGE_PACKAGE_OUT = 'workspace/downloads/memoed-chrome-judge.zip';
export const JUDGE_CLOUD_ENABLED = Boolean(process.env.MEMOED_CLOUD_OPTIONS);

export const DEPLOY_MANIFEST = [
  // Core web app shell, landing (/), judges page (/for-judge/), workspace (/workspace/), and compatibility redirect (/workspace.html)
  { src: path.join(APP_ROOT, 'src', 'index.html'), out: 'index.html', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'shared-chrome.css'), out: 'shared-chrome.css', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'landing.css'), out: 'landing.css', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'landing.js'), out: 'landing.js', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'favicon.svg'), out: 'favicon.svg', group: 'app' },
  { src: path.join(APP_ROOT, 'src', '404.html'), out: '404.html', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'for-judge', 'index.html'), out: 'for-judge/index.html', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'for-judge', 'judge.css'), out: 'for-judge/judge.css', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'for-judge', 'judge.js'), out: 'for-judge/judge.js', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace.html'), out: 'workspace.html', group: 'compat' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'index.html'), out: 'workspace/index.html', group: 'workspace-html' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'workspace.css'), out: 'workspace/workspace.css', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'workspace.js'), out: 'workspace/workspace.js', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'data.js'), out: 'workspace/data.js', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'shared.js'), out: 'workspace/shared.js', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'storage.js'), out: 'workspace/storage.js', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'judge-comparison.js'), out: 'workspace/judge-comparison.js', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'chrome-reading.js'), out: 'workspace/chrome-reading.js', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'chrome-setup.js'), out: 'workspace/chrome-setup.js', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'source-question.js'), out: 'workspace/source-question.js', group: 'app' },
  { src: path.join(REPO_ROOT, 'apps', 'companion', 'src', 'open-chrome-goal.ts'), out: 'workspace/open-goal.js', group: 'goal-sender' },
  { src: path.join(REPO_ROOT, 'apps', 'companion', 'index.html'), out: 'workspace/companion/local/index.html', group: 'judge-local-html' },
  { src: path.join(REPO_ROOT, 'apps', 'companion', 'companion.css'), out: 'workspace/companion/companion.css', group: 'app' },
  { src: path.join(REPO_ROOT, 'apps', 'companion', 'src', 'main.ts'), out: 'workspace/companion/local/main.js', group: 'judge-local-sdk' },
  ...(JUDGE_CLOUD_ENABLED ? ['index.html', 'main.js'].map(name => ({
    src: path.join(REPO_ROOT, 'apps', 'companion', 'dist', 'cloud', name),
    out: 'workspace/companion/cloud/' + name,
    group: name === 'index.html' ? 'judge-cloud-html' : 'judge-cloud-sdk',
  })) : []),
  { src: path.join(REPO_ROOT, 'docs', 'demo', 'carmel-guide.html'), out: 'samples/carmel-guide.html', group: 'sample-example' },
  { src: path.join(APP_ROOT, 'src', '_headers'), out: '_headers', group: 'sample-example' },

  ...(JUDGE_PACKAGE ? [{ src: path.resolve(JUDGE_PACKAGE), out: JUDGE_PACKAGE_OUT, group: 'judge-package' }] : []),

  // Approved public-safe product assets (owned inside apps/web/assets)
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'hero-video-poster.webp'),
    out: 'assets/images/hero-video-poster.webp',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'carmel-beach-dawn.webp'),
    out: 'assets/images/carmel-beach-dawn.webp',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'pfeiffer-beach-sign.webp'),
    out: 'assets/images/pfeiffer-beach-sign.webp',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'cypress-inn-parking.webp'),
    out: 'assets/images/cypress-inn-parking.webp',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'carmel-lagoon-lookout.webp'),
    out: 'assets/images/carmel-lagoon-lookout.webp',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'device-ios-prep.webp'),
    out: 'assets/images/device-ios-prep.webp',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'device-android-review.webp'),
    out: 'assets/images/device-android-review.webp',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'capture-chrome-save.webp'),
    out: 'assets/images/capture-chrome-save.webp',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'capture-chrome-sidepanel.webp'),
    out: 'assets/images/capture-chrome-sidepanel.webp',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'proof-nano-sdk.webp'),
    out: 'assets/images/proof-nano-sdk.webp',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'proof-cloud-gemini.webp'),
    out: 'assets/images/proof-cloud-gemini.webp',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'proof-rust-arch.webp'),
    out: 'assets/images/proof-rust-arch.webp',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'voice-coast.webp'),
    out: 'assets/images/voice-coast.webp',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'images', 'field-notes.webp'),
    out: 'assets/images/field-notes.webp',
    group: 'approved-asset',
  },

  // Synthetic sample media rendered by the workspace (from git-tracked preview/public/media),
  // published under neutral Carmel sample names. carmel-beach-0816-waves.mp4 also backs the HTTP Range 206 gate.
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'web', 'checklist.jpg'),
    out: 'media/web/checklist.jpg',
    group: 'sample-media',
  },
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'gyeongpo-0816.jpg'),
    out: 'media/carmel-beach-0816.jpg',
    group: 'sample-media',
  },
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'gyeongpo-0816-waves.mp4'),
    out: 'media/carmel-beach-0816-waves.mp4',
    group: 'sample-media',
  },
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'sokcho-0620.jpg'),
    out: 'media/monterey-harbor-0620.jpg',
    group: 'sample-media',
  },
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'unclear-beach.jpg'),
    out: 'media/unclear-beach.jpg',
    group: 'sample-media',
  },
  { src: path.join(assetRoot, 'corpus.json'), out: 'demo/corpus.json', group: 'demo' },
  { src: path.join(assetRoot, 'CC0.md'), out: 'demo/CC0.md', group: 'demo' },
  ...['index.html', 'demo.css', 'main.js', 'session.js', 'workspace.js', 'ai-question.js'].map((name) => ({
    src: path.join(APP_ROOT, 'src', 'demo', name), out: 'demo/' + name, group: 'demo',
  })),
  { src: path.join(REPO_ROOT, 'apps', 'companion', 'src', 'demo-device.ts'), out: 'demo/device-ai.js', group: 'demo-sdk' },
  ...['firebase-LICENSE.txt', 'idb-LICENSE.txt'].map((name) => ({
    src: path.join(REPO_ROOT, 'docs-site', 'vendor', name), out: 'demo/' + name, group: 'demo-license',
  })),
  ...DEMO_CORPUS.sources.map((source) => ({
    src: path.join(assetRoot, 'originals', demoOriginalName(source)),
    out: source.originalPath.slice(1),
    group: 'demo-original',
  })),
];
