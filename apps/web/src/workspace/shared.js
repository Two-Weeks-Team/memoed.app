// Memoed Web Review — Shared Brand Mark, Crisp Inline SVG Icons, Escaping & Provenance Helpers
// Lowercase 'm' monogram path matches Memoed's approved iOS/Android/Chrome brand mark.

export const BRAND_MARK_SVG = `
<svg class="brand-mark-svg" viewBox="0 0 100 100" fill="currentColor" aria-hidden="true">
  <path d="M9.5,24.8 C14,24.3 18.4,23 22.2,21.2 V77.5 H9.5 Z" />
  <path d="M26.2,34.4 C30.4,25.4 36.6,21.8 43.6,21.8 C51.6,21.8 56.3,27.2 56.3,37.4 V77.5 H43.6 V38.6 C43.6,32.6 41,29.4 36.4,29.4 C32,29.4 28.6,32.8 26.2,39.4 Z" />
  <path d="M60.3,34.4 C64.5,25.4 70.7,21.8 77.7,21.8 C85.7,21.8 90.5,27.2 90.5,37.4 V77.5 H77.8 V38.6 C77.8,32.6 75.2,29.4 70.6,29.4 C66.2,29.4 62.8,32.8 60.3,39.4 Z" />
</svg>`;

const ICON_PATHS = {
  mic: '<path d="M12 3a3 3 0 0 0-3 3v6a3 3 0 1 0 6 0V6a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><path d="M12 19v3"/><path d="M8.5 22h7"/>',
  camera:
    '<path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h2l1.4-2h4.2l1.4 2h2A2.5 2.5 0 0 1 20 8.5v9A2.5 2.5 0 0 1 17.5 20h-11A2.5 2.5 0 0 1 4 17.5v-9Z"/><circle cx="12" cy="12.5" r="3.2"/>',
  note: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  book: '<path d="M3.5 5.5A2.25 2.25 0 0 1 5.75 3.25h4.5c1.1 0 1.75.45 1.75 1.25 0-.8.65-1.25 1.75-1.25h4.5A2.25 2.25 0 0 1 20.5 5.5v12a.75.75 0 0 1-.75.75h-6c-1 0-1.75.5-1.75 1.25 0-.75-.75-1.25-1.75-1.25h-6a.75.75 0 0 1-.75-.75v-12Z"/><path d="M12 4.5v15"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  video: '<rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-2.5v9L16 14"/>',
  check: '<path d="m5 12.5 4.2 4.2L19 7"/>',
  verified:
    '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.3 2.4 2.4 4.8-5.1"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  layers: '<path d="m12 3 9 4.5-9 4.5-9-4.5Z"/><path d="m3 12.5 9 4.5 9-4.5"/><path d="m3 17 9 4.5 9-4.5"/>',
  bookmark: '<path d="M6 4.5A1.5 1.5 0 0 1 7.5 3h9A1.5 1.5 0 0 1 18 4.5V21l-6-3.5L6 21V4.5Z"/>',
  plus: '<path d="M12 5v14"/><path d="M5 12h14"/>',
  arrowRight: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
  arrowLeft: '<path d="M19 12H5"/><path d="m11 6-6 6 6 6"/>',
  chevronRight: '<path d="m9 6 6 6-6 6"/>',
  close: '<path d="m6 6 12 12"/><path d="m18 6-12 12"/>',
  doc: '<path d="M7 3h7l5 5v13H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Z"/><path d="M14 3v5h5"/><path d="M9 13h6"/><path d="M9 17h4"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><circle cx="12" cy="16.2" r="0.6" fill="currentColor"/>',
  share: '<path d="M12 3v12"/><path d="m7 8 5-5 5 5"/><path d="M5 15v4a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/>',
  rotate: '<path d="M4 12a8 8 0 1 0 2.3-5.6L4 8.7"/><path d="M4 4v4.7h4.7"/>',
  users: '<circle cx="9" cy="8.5" r="3"/><path d="M3.5 19a5.5 5.5 0 0 1 11 0"/><circle cx="17" cy="9.5" r="2.2"/><path d="M16 14.8a4.2 4.2 0 0 1 4.5 4.2"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 0 0-5.7-5.7L11 7.3"/><path d="M14 10a4 4 0 0 0-5.7 0l-2.8 2.8a4 4 0 1 0 5.7 5.7L13 16.7"/>',
  more: '<circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
};

export function icon(name, cls = '') {
  const path = ICON_PATHS[name] || '';
  return `<svg class="ico ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}

export function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function highlightText(text, query) {
  const safe = esc(text);
  const terms = String(query || '')
    .trim()
    .split(/[\s,?.!'"’“”]+/)
    .filter((t) => t.length >= 2)
    .slice(0, 6);
  if (!terms.length) return safe;
  const pattern = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  try {
    return safe.replace(new RegExp(`(${pattern})`, 'gi'), '<mark>$1</mark>');
  } catch {
    return safe;
  }
}

export function originMeta(source) {
  if (source.origin === 'savedWeb') {
    return { label: 'Saved reading', icon: 'book', tone: 'reading' };
  }
  if (source.origin === 'shared') {
    return { label: 'Shared by friend', icon: 'users', tone: 'muted' };
  }
  if (source.origin === 'unknownImport') {
    return { label: 'Imported · unconfirmed', icon: 'camera', tone: 'muted' };
  }
  if (source.purpose === 'plan') {
    return { label: 'My plan note', icon: 'mic', tone: 'lived' };
  }
  if (source.kind === 'photo') return { label: 'My photo', icon: 'camera', tone: 'lived' };
  if (source.kind === 'video') return { label: 'My video', icon: 'video', tone: 'lived' };
  if (source.kind === 'voice') return { label: 'My recording', icon: 'mic', tone: 'lived' };
  return { label: 'My note', icon: 'note', tone: 'lived' };
}

export function renderBadge(label, iconName, tone = 'muted') {
  return `<span class="badge badge-${tone}">${icon(iconName, 'sm')}<span>${esc(label)}</span></span>`;
}
