// Apply saved theme before first paint to avoid a flash, and put the
// toggle thumb in its final position immediately (boot-dark) so it
// does not slide across on refresh. app.js adds theme-ready once the
// checkbox state is set, re-enabling the slide transition.
try {
  var t = localStorage.getItem('xarchive-theme');
  if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  var dark = t === 'dark' ||
    (t !== 'light' && window.matchMedia &&
     window.matchMedia('(prefers-color-scheme: dark)').matches);
  if (dark) document.documentElement.classList.add('boot-dark');
} catch (e) {}
