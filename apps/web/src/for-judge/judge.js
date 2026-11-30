// For Judges — film facade (YouTube loads only after an explicit click) and the shared small-screen menu.

const YT_EMBED = 'https://www.youtube-nocookie.com/embed/QgEnE1_rjAY?autoplay=1&rel=0&modestbranding=1&playsinline=1';

const filmEl = document.getElementById('film');
const filmFrame = document.getElementById('film-frame');
const filmPlay = document.getElementById('film-play');

filmPlay?.addEventListener('click', () => {
  if (!filmEl || !filmFrame || filmEl.dataset.state === 'playing') return;
  const iframe = document.createElement('iframe');
  iframe.className = 'film-embed';
  iframe.src = YT_EMBED;
  iframe.title = 'Memoed — #BuildHybridAI 2026 demo film (2:50, 4K)';
  iframe.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  iframe.allowFullscreen = true;
  iframe.referrerPolicy = 'strict-origin-when-cross-origin';
  iframe.setAttribute('data-testid', 'film-embed');
  filmFrame.replaceChildren(iframe);
  filmEl.dataset.state = 'playing';
});

// Shared header menu: close on link choice, outside click, or Escape.
const navMenu = document.getElementById('nav-menu');
if (navMenu) {
  navMenu.addEventListener('click', (e) => {
    if (e.target.closest('a')) navMenu.removeAttribute('open');
  });
  document.addEventListener('click', (e) => {
    if (navMenu.open && !navMenu.contains(e.target)) navMenu.removeAttribute('open');
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !navMenu.open) return;
    navMenu.removeAttribute('open');
    navMenu.querySelector('summary')?.focus();
  });
}
