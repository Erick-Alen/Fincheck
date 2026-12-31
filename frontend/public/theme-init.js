(function () {
  try {
    var stored = localStorage.getItem('fincheck:theme') || 'system';
    var isDark =
      stored === 'dark' ||
      (stored === 'system' &&
        window.matchMedia &&
        window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', Boolean(isDark));
    document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
  } catch (e) {}
})();
