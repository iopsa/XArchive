// Apply saved theme before first paint to avoid a flash.
try {
  var t = localStorage.getItem('xarchive-theme');
  if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
} catch (e) {}
