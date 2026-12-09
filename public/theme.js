// Applied before first paint to avoid a light/dark flash.
(function () {
  var t = localStorage.getItem('bb-theme') || 'auto';
  var dark = t === 'dark' || (t === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
})();
