// Applies the dashboard theme before first paint, from the copy cached when it was last loaded
// or saved (Settings.md stays the source of truth; the page re-reads it right after). Falls back
// to bronze, following the system's light or dark mode.
(function () {
  var t = {};
  try { t = JSON.parse(localStorage.getItem('secretary-theme') || '{}') || {}; } catch (e) { t = {}; }
  var d = document.documentElement;
  d.setAttribute('data-theme', ['bronze', 'midnight', 'aubergine', 'deepsea'].indexOf(t.theme) >= 0 ? t.theme : 'bronze');
  d.setAttribute('data-mode', ['system', 'dark', 'light'].indexOf(t.mode) >= 0 ? t.mode : 'system');
})();
