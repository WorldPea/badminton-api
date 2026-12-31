// 旧服务也会读取最新静态文件，获取不到清单时保留原首页。
(async () => {
  const nav = document.getElementById('module-nav');
  try {
    const response = await (globalThis.webFetch || fetch)('/api/modules');
    if (!response.ok) return;
    const { modules } = await response.json();
    for (const mod of modules) {
      if (mod.page) continue;
      const link = document.createElement('a');
      link.href = '/assistant.html?module=' + encodeURIComponent(mod.id);
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = mod.name;
      nav.appendChild(link);
    }
    nav.hidden = !nav.children.length;
  } catch {
    nav.hidden = true;
  }
})();
