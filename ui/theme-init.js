// Applies the dashboard theme before first paint, from the copy cached when it was last loaded
// or saved (Settings.md stays the source of truth; the page re-reads it right after). Falls back
// to bronze, following the system's light or dark mode. Also keeps the browser's theme-color on
// the active palette's ground, and marks the page hidden so CSS motion pauses in a background tab.
(function () {
  var t = {};
  try { t = JSON.parse(localStorage.getItem('secretary-theme') || '{}') || {}; } catch (e) { t = {}; }
  var d = document.documentElement;
  var theme = ['bronze', 'midnight', 'aubergine', 'deepsea'].indexOf(t.theme) >= 0 ? t.theme : 'bronze';
  var mode = ['system', 'dark', 'light'].indexOf(t.mode) >= 0 ? t.mode : 'system';
  d.setAttribute('data-theme', theme);
  d.setAttribute('data-mode', mode);
  // The ground of each palette, dark then light (globals.css).
  var GROUND = { bronze: ['#110e0b', '#efe7da'], midnight: ['#070a12', '#e8ecf4'], aubergine: ['#0f0a10', '#f2eaea'], deepsea: ['#06100f', '#e6eeeb'] };
  var light = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
  function paint() {
    var th = d.getAttribute('data-theme'); var mo = d.getAttribute('data-mode');
    var isLight = mo === 'light' || (mo === 'system' && light && light.matches);
    var g = (GROUND[th] || GROUND.bronze)[isLight ? 1 : 0];
    var m = document.querySelector('meta[name="theme-color"]');
    if (!m) { m = document.createElement('meta'); m.setAttribute('name', 'theme-color'); document.head.appendChild(m); }
    m.setAttribute('content', g);
  }
  paint();
  window.addEventListener('secretary:look', paint);
  if (light && light.addEventListener) light.addEventListener('change', paint);
  function vis() { if (document.hidden) d.setAttribute('data-hidden', ''); else d.removeAttribute('data-hidden'); }
  document.addEventListener('visibilitychange', vis);
  vis();
})();
