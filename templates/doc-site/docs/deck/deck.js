/*
 * Shared behaviour of the slide decks in docs/ (presentation.html and any
 * further deck): paging, keyboard, fullscreen, theme, and the short/full toggle.
 *
 * Two decks over one set of slides: "full" shows every slide, "short" only the
 * sections marked data-short. Each deck names its short version on the #mode
 * button (data-short-label="Concise" or "Essential"), and remembers the reader's
 * choice under its own key (<body data-deck="...">). The URL hash is the
 * position in the deck shown.
 */
(function () {
  var all = [].slice.call(document.querySelectorAll('.slide'));
  var slides = all;
  var dots = document.getElementById('dots');
  var bar = document.getElementById('bar');
  var count = document.getElementById('count');
  var prev = document.getElementById('prev');
  var next = document.getElementById('next');
  var modeBtn = document.getElementById('mode');
  var shortLabel = modeBtn.getAttribute('data-short-label') || 'Short';
  var shortSet = all.filter(function (s) { return s.hasAttribute('data-short'); });
  var MODE_KEY = 'ds-deck-mode:' + (document.body.getAttribute('data-deck') || 'deck');
  var i = 0;

  function setMode(m, keep) {
    var cur = slides[i];
    slides = m === 'short' ? shortSet : all;
    modeBtn.setAttribute('aria-pressed', m === 'short' ? 'true' : 'false');
    modeBtn.firstChild.textContent = m === 'short' ? 'Full deck' : shortLabel;
    modeBtn.title = m === 'short' ? 'Show all ' + all.length + ' slides' : 'Show the ' + shortLabel.toLowerCase() + ' deck (' + shortSet.length + ' slides)';
    modeBtn.setAttribute('aria-label', modeBtn.title);
    dots.innerHTML = '';
    slides.forEach(function (_, n) {
      var d = document.createElement('i');
      d.addEventListener('click', function () { go(n); });
      dots.appendChild(d);
    });
    var k = keep ? slides.indexOf(cur) : -1;
    if (k < 0) {
      /* The current slide is not in this deck: show the nearest earlier one that is. */
      k = 0;
      slides.forEach(function (s, n) { if (all.indexOf(s) <= all.indexOf(cur)) k = n; });
    }
    go(k);
  }

  function go(n) {
    i = Math.max(0, Math.min(slides.length - 1, n));
    all.forEach(function (s) { s.classList.toggle('on', s === slides[i]); });
    [].forEach.call(dots.children, function (d, k) { d.classList.toggle('on', k === i); });
    bar.style.width = ((i + 1) / slides.length * 100) + '%';
    count.textContent = (i + 1) + ' / ' + slides.length;
    prev.disabled = i === 0;
    next.disabled = i === slides.length - 1;
    if (location.hash !== '#' + (i + 1)) history.replaceState(null, '', '#' + (i + 1));
  }

  modeBtn.addEventListener('click', function () {
    var m = modeBtn.getAttribute('aria-pressed') === 'true' ? 'full' : 'short';
    setMode(m, true);
    try { localStorage.setItem(MODE_KEY, m); } catch (e) { console.warn('Deck mode not saved: storage unavailable', e); }
  });

  prev.addEventListener('click', function () { go(i - 1); });
  next.addEventListener('click', function () { go(i + 1); });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowRight' || e.key === 'PageDown' || e.key === ' ') { go(i + 1); e.preventDefault(); }
    else if (e.key === 'ArrowLeft' || e.key === 'PageUp') { go(i - 1); }
    else if (e.key === 'Home') { go(0); }
    else if (e.key === 'End') { go(slides.length - 1); }
    else if (e.key === 'f') { toggleFull(); }
  });

  function toggleFull() {
    if (document.fullscreenElement) { document.exitFullscreen(); }
    else if (document.documentElement.requestFullscreen) { document.documentElement.requestFullscreen(); }
  }
  document.getElementById('full').addEventListener('click', toggleFull);

  /* Theme: system → light → dark → system. "system" follows prefers-color-scheme live. */
  var root = document.documentElement;
  var btn = document.getElementById('theme');
  var ORDER = ['system', 'light', 'dark'];
  var LOOK = { system: ['◐', 'System'], light: ['☀', 'Light'], dark: ['☾', 'Dark'] };
  function show(t) {
    root.setAttribute('data-theme', t);
    var nextT = ORDER[(ORDER.indexOf(t) + 1) % ORDER.length];
    btn.firstChild.textContent = LOOK[t][0];
    btn.lastChild.textContent = LOOK[t][1];
    btn.title = 'Theme: ' + LOOK[t][1].toLowerCase() + ' (click for ' + LOOK[nextT][1].toLowerCase() + ')';
    btn.setAttribute('aria-label', btn.title);
  }
  var current = root.getAttribute('data-theme');
  if (ORDER.indexOf(current) < 0) current = 'system';
  show(current);
  btn.addEventListener('click', function () {
    var t = ORDER[(ORDER.indexOf(root.getAttribute('data-theme')) + 1) % ORDER.length];
    show(t);
    try { localStorage.setItem('ds-deck-theme', t); } catch (e) { console.warn('Theme not saved: storage unavailable', e); }
  });

  var mode = 'full';
  try { mode = localStorage.getItem(MODE_KEY) === 'short' ? 'short' : 'full'; } catch (e) { console.warn('Deck mode not read: storage unavailable', e); }
  setMode(mode, false);
  function fromHash() { go(parseInt((location.hash || '#1').slice(1), 10) - 1 || 0); }
  /* Editing the hash in the address bar (or a link to #N) changes the URL
     without reloading the page, so the slide has to follow the hash. */
  window.addEventListener('hashchange', fromHash);
  fromHash();
})();
