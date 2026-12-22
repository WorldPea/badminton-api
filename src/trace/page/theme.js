(() => {
  try {
    const saved = localStorage.getItem('theme');
    document.documentElement.dataset.theme = saved === 'day' ? 'day' : 'night';
  } catch {
    document.documentElement.dataset.theme = 'night';
  }
})();
