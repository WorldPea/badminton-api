(async () => {
  const $ = id => document.getElementById(id);
  const heading = $('assistant-heading');
  const nav = $('module-nav');
  let modules;
  try {
    const response = await fetch('/api/modules');
    if (response.ok) modules = (await response.json()).modules;
  } catch {
    // 未能确认启用的助手时，不能把问题发给默认模块。
  }
  if (!Array.isArray(modules)) {
    heading.textContent = '无法加载助手列表，请刷新页面重试。';
    return;
  }

  const requested = new URLSearchParams(location.search).getAll('module');
  const current = modules.find(mod => !mod.page &&
    (requested.length === 0 || (requested.length === 1 && mod.id === requested[0])));
  for (const mod of modules) {
    if (mod === current) continue;
    const link = document.createElement('a');
    link.href = mod.page || '/assistant.html?module=' + encodeURIComponent(mod.id);
    link.textContent = mod.name;
    nav.appendChild(link);
  }
  nav.hidden = !nav.children.length;
  if (!current) {
    heading.textContent = '此助手不可用，请从上方选择其他助手。';
    return;
  }

  const form = $('assistant-form');
  const input = $('assistant-input');
  const send = $('assistant-send');
  const clear = $('assistant-clear');
  const status = $('assistant-status');
  const log = $('assistant-log');
  document.title = $('assistant-title').textContent = current.name;
  heading.textContent = '有什么想问的？';
  if (current.id === 'mcp') {
    heading.textContent = '想用外部工具查什么？';
    $('mcp-guide').hidden = false;
  }
  if (current.id === 'knowledge') {
    heading.textContent = '想从笔记里找什么？';
    $('knowledge-guide').hidden = false;
    const example = $('assistant-example');
    example.onclick = () => {
      input.value = example.textContent;
      input.focus();
    };
  }
  form.hidden = input.disabled = false;

  function say(role, text) {
    const line = document.createElement('p');
    line.className = role;
    line.textContent = text;
    log.appendChild(line);
    line.scrollIntoView({ block: 'start' });
  }

  clear.onclick = () => {
    log.replaceChildren();
    clear.hidden = true;
    $('assistant-start').hidden = false;
    input.value = '';
    input.focus();
  };
  input.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      form.requestSubmit();
    }
  };
  form.onsubmit = async event => {
    event.preventDefault();
    const content = input.value.trim();
    if (!content || send.disabled) return;
    send.disabled = clear.disabled = true;
    $('assistant-start').hidden = true;
    clear.hidden = false;
    input.value = '';
    say('user', content);
    status.textContent = '正在查询…';
    try {
      const response = await fetch('/api/agent?module=' + encodeURIComponent(current.id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content }] }),
      });
      const reply = await response.json();
      if (response.ok && reply.action === 'text' && typeof reply.text === 'string' && reply.text.trim()) {
        say('assistant', reply.text);
      } else {
        say('error', !response.ok && typeof reply.error === 'string' ? reply.error : '未收到有效回复，请稍后重试。');
      }
    } catch {
      say('error', '请求失败，请检查连接后重试。');
    } finally {
      send.disabled = clear.disabled = false;
      status.textContent = '';
    }
  };
})();
