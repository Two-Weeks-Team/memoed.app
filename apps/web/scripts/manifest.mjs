// Explicit allowlist manifest for the Memoed static web build (apps/web/dist).
// Every deployed file must be listed here intentionally; bulk directory copies are disallowed.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(__dirname, '..');
export const REPO_ROOT = path.resolve(APP_ROOT, '..', '..');
export const DIST_DIR = path.join(APP_ROOT, 'dist');

export const DEPLOY_MANIFEST = [
  // Core web app shell, landing (/), workspace (/workspace/), and compatibility redirect (/workspace.html)
  { src: path.join(APP_ROOT, 'src', 'index.html'), out: 'index.html', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'landing.css'), out: 'landing.css', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'landing.js'), out: 'landing.js', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'favicon.svg'), out: 'favicon.svg', group: 'app' },
  { src: path.join(APP_ROOT, 'src', '404.html'), out: '404.html', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace.html'), out: 'workspace.html', group: 'compat' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'index.html'), out: 'workspace/index.html', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'workspace.css'), out: 'workspace/workspace.css', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'workspace.js'), out: 'workspace/workspace.js', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'data.js'), out: 'workspace/data.js', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'shared.js'), out: 'workspace/shared.js', group: 'app' },
  { src: path.join(APP_ROOT, 'src', 'workspace', 'storage.js'), out: 'workspace/storage.js', group: 'app' },

  // Approved new public-safe product assets (owned inside apps/web/assets)
  {
    src: path.join(APP_ROOT, 'assets', 'audio', 'gangmun-voice.wav'),
    out: 'assets/audio/gangmun-voice.wav',
    group: 'approved-asset',
  },
  {
    src: path.join(APP_ROOT, 'assets', 'audio', 'gangmun-cues.json'),
    out: 'assets/audio/gangmun-cues.json',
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

  // Exact tracked sample media actually rendered by landing & workspace (from git-tracked preview/public/media)
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'web', 'sunrise.jpg'),
    out: 'media/web/sunrise.jpg',
    group: 'sample-media',
  },
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'web', 'checklist.jpg'),
    out: 'media/web/checklist.jpg',
    group: 'sample-media',
  },
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'capture', 'parking.webp'),
    out: 'media/capture/parking.webp',
    group: 'sample-media',
  },
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'gangmun-0817.jpg'),
    out: 'media/gangmun-0817.jpg',
    group: 'sample-media',
  },
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'gyeongpo-0816.jpg'),
    out: 'media/gyeongpo-0816.jpg',
    group: 'sample-media',
  },
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'gyeongpo-0816-waves.mp4'),
    out: 'media/gyeongpo-0816-waves.mp4',
    group: 'sample-media',
  },
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'sokcho-0620.jpg'),
    out: 'media/sokcho-0620.jpg',
    group: 'sample-media',
  },
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'hyeopjae-0503.jpg'),
    out: 'media/hyeopjae-0503.jpg',
    group: 'sample-media',
  },
  {
    src: path.join(REPO_ROOT, 'preview', 'public', 'media', 'unclear-beach.jpg'),
    out: 'media/unclear-beach.jpg',
    group: 'sample-media',
  },
];
