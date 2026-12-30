(async () => {
  const $ = id => document.getElementById(id);
  const heading = $('assistant-heading');
  const nav = $('module-nav');
  let modules;
  try {
    const response = await (globalThis.webFetch || fetch)('/api/modules');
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
  const stop = $('assistant-stop');
  const live = $('assistant-live');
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

  /** 服务端明确返回的错误带 status，提示可以直接展示。 */
  async function ask(messages, signal) {
    const path = '/api/agent?module=' + encodeURIComponent(current.id);
    if (globalThis.streamAgent) return streamAgent(path, { messages, signal, onEvent(event, data) {
      if (event !== 'delta') return;
      live.textContent += data.text;
      live.hidden = false;
      status.textContent = '正在生成回答…';
    } });
    const response = await (globalThis.webFetch || fetch)(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages }),
    });
    const reply = await response.json();
    if (!response.ok) throw Object.assign(new Error(reply.error || '未收到有效回复，请稍后重试。'), { status: response.status || 400 });
    return reply;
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
    // 每次只问一个问题，服务端不保存对话，停止时断开连接即可。
    const controller = globalThis.streamAgent && new AbortController();
    if (controller) {
      stop.onclick = () => controller.abort();
      stop.hidden = false;
      send.hidden = true;
    }
    try {
      const reply = await ask([{ role: 'user', content }], controller?.signal);
      if (reply.action === 'text' && typeof reply.text === 'string' && reply.text.trim()) say('assistant', reply.text);
      else say('error', '未收到有效回复，请稍后重试。');
    } catch (error) {
      if (controller?.signal.aborted) {
        if (live.textContent) say('assistant', live.textContent + '（未完成）');
        say('stopped', '已停止。');
      } else say('error', error.status || error.lost ? error.message : '请求失败，请检查连接后重试。');
    } finally {
      send.disabled = clear.disabled = send.hidden = false;
      stop.hidden = live.hidden = true;
      live.textContent = status.textContent = '';
      // “停止”按钮隐藏后，焦点还给输入框。
      if (controller?.signal.aborted) input.focus();
    }
  };
})();
