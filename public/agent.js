// 对话只保留在本页。模型只看需求与草稿，不回传库存、任务、订单或付款结果。
(() => {
  const dialog = $('agent');
  const input = $('agent-input');
  const card = $('agent-card');
  const names = { preview: '试算', book: '立即订场', release: '定时抢场', watch: '捡漏' };
  const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body) });
  let history = [];
  let current = null;
  let settings = {};
  let ready = false;
  let busy = false;

  function bottom() {
    $('agent-scroll').scrollTop = $('agent-scroll').scrollHeight;
  }

  function say(text, className = '') {
    const line = document.createElement('div');
    line.className = className;
    line.textContent = text;
    $('agent-log').appendChild(line);
    bottom();
  }

  function progress(text = '') {
    busy = Boolean(text);
    $('agent-progress').textContent = text;
    for (const id of ['agent-new', 'agent-tasks', 'agent-settings', 'agent-save', 'agent-cancel']) $(id).disabled = busy;
    $('agent-send').disabled = busy || !ready;
    input.disabled = !ready;
    $('agent-start').hidden = !ready || $('agent-log').childElementCount > 0;
    if ($('agent-setup').hidden) bottom();
  }

  function editSettings(editing) {
    dialog.dataset.editing = String(editing);
    $('agent-setup').hidden = !editing;
    $('agent-settings').setAttribute('aria-expanded', String(editing));
    $('agent-key').value = '';
    $('agent-config-error').textContent = '';
    if (editing) {
      $('agent-url').value = settings.baseUrl || 'https://api.deepseek.com';
      $('agent-name').value = settings.model || 'deepseek-flash';
      $('agent-key').placeholder = settings.hasApiKey ? '已保存，留空保留原密钥' : '请输入 API Key';
      $('agent-key-hint').textContent = '更换服务地址需重新输入密钥。本机服务可不填。';
      $('agent-scroll').scrollTop = 0;
      $('agent-url').focus();
    } else if (ready) {
      input.focus();
    }
  }

  function applySettings(data) {
    settings = data;
    ready = Boolean(data.model);
    $('agent-model').textContent = ready ? `${data.model} · ${data.host}` : '尚未配置模型';
    editSettings(!ready);
  }

  async function configure() {
    if (busy) return;
    progress('正在读取模型配置…');
    try {
      applySettings(await api('/api/agent'));
    } catch (error) {
      settings = {};
      ready = false;
      $('agent-model').textContent = error.status === 404 ? '请重启本地服务以加载订场助手' : error.message;
      editSettings(true);
    } finally {
      progress();
      if (ready) input.focus();
    }
  }

  async function saveSettings(event) {
    event.preventDefault();
    if (busy) return;
    progress('正在保存设置…');
    $('agent-config-error').textContent = '';
    try {
      const saved = await post('/api/agent/config', {
        baseUrl: $('agent-url').value.trim(),
        model: $('agent-name').value.trim(),
        apiKey: $('agent-key').value.trim(),
      });
      applySettings(saved);
      resetChat();
      $('agent-model').textContent += ' · 已保存';
    } catch (error) {
      $('agent-config-error').textContent = error.status === 404 ? '请重启本地服务后再保存。' : error.message;
    } finally {
      $('agent-key').value = '';
      progress();
    }
  }

  function discard() {
    current = null;
    card.hidden = true;
    card.reset();
    $('agent-error').textContent = '';
  }

  async function listTasks() {
    const { tasks } = await api('/api/tasks');
    const pending = tasks.filter(isUnknownTask);
    const active = tasks.filter(isActiveTask);
    const lines = pending.map(t => `${t.date} · ${t.paymentUnknown ? '支付' : '建单'}结果未知，请先核对原订单，勿重复提交。`);
    lines.push(active.length ? `当前有 ${active.length} 个进行中的任务` : '当前没有等待或运行中的任务。');
    for (const task of active) {
      const watch = task.mode === 'watch';
      const when = watch ? `盯到 ${clockText(task.until, true)}` : `${clockText(task.releaseAt, true)} 开抢`;
      const policy = !task.confirm ? '只探路' : task.cardPay ? '允许扣卡' : '建单后手动付款';
      const plan = task.plan;
      const courts = plan.choices ? '按指定组合' : `${isFlexPlan(plan) ? '优先两块，允许一块' : plan.courtsNeeded + ' 块'} · ${plan.courts.join(' › ')}`;
      lines.push(`${task.date} · ${watch ? '捡漏' : '定时'} · ${when}\n${plan.windows.map(windowText).join(' / ')} · ${policy}\n${courts}`);
    }
    say(lines.join('\n\n'));
  }

  function syncCard() {
    if (!current) return;
    const immediate = current.action === 'book';
    const order = immediate || $('agent-auto').checked;
    $('agent-auto-row').hidden = immediate;
    $('agent-fast-row').hidden = !order || current.action !== 'release';
    if ($('agent-fast-row').hidden) $('agent-fast').checked = false;
    $('agent-pay-row').hidden = !order || !state.config.cardPay;
    if ($('agent-pay-row').hidden) $('agent-pay').checked = false;
    const pay = $('agent-pay').checked;
    $('agent-limit-row').hidden = !pay;
    if (!pay) $('agent-limit').value = '';
    $('agent-policy').textContent = !order ? '仅探路，命中时记录结果，不建单、不扣款。'
      : pay ? '无合格卡价时不建单。扣款上限不能超过整单原价上限。'
      : '按原价建待付款单，需自行在小程序付款。';
    const action = immediate ? '立即建单' : order ? '挂自动建单任务' : '挂只探路任务';
    $('agent-run').textContent = action + (pay ? '并授权扣卡' : '');
    $('agent-run').className = order ? 'danger' : 'primary';
    bottom();
  }

  async function showDraft(draft) {
    const { action, timing, params } = draft;
    const { date, window, courts, courtsNeeded } = params;
    const venue = state.header?.stadium?.name;
    if (!venue || state.config?.stadiumId !== draft.stadiumId) throw new Error('请先刷新主页面，核对登录态和场馆。');
    const summary = [
      `${names[action]} · ${date} ${weekday(date)} · ${window.join('–')}`,
      venue, `${courtsNeeded} 块 · 全程同场 · ${courts.join(' › ')}`,
    ];
    if (timing) summary.push(timing);
    if (action === 'book' || action === 'preview') {
      progress('正在试算实时余场…');
      if (action === 'preview') say(summary.join('\n'));
      const { selection } = await post('/api/preview', params);
      const selected = [...new Set(selection.cells.map(c => c.court))];
      if (selected.length !== courtsNeeded || selected.some(c => !courts.includes(c)) ||
          selection.window.join('-') !== window.join('-')) throw new Error('试算结果与条件不符，请重新核对。');
      const total = selection.totalPrice / 100;
      const result = `试算命中 ${selected.join('、')}，原价合计 ${money(selection.totalPrice)}`;
      if (params.maxPrice != null && total > params.maxPrice) return say(result + '，超过原价上限。未建单。', 'agent-warn');
      if (action === 'preview') return say(result + '。仅试算，未锁场。');
      // 复查库存时只允许试算命中的场地，缺任意一块即失败。
      summary.push(`仅订 ${selected.join('、')} · 试算原价 ${money(selection.totalPrice)} · 未锁场`);
      draft = { ...draft, params: { ...params, courts: selected, maxPrice: params.maxPrice ?? total } };
    }
    if (draft.expiresAt <= nowMs()) throw new Error('方案时间已过，请重新指定时间。');
    current = { ...draft, venue };
    $('agent-summary').textContent = summary.join('\n');
    $('agent-max').value = current.params.maxPrice ?? '';
    $('agent-max').placeholder = `建单必填，最高 ${money(state.config.maxPrice)}`;
    card.hidden = false;
    syncCard();
  }

  async function chat(text, localTasks = false) {
    if (busy || !text || (!ready && !localTasks)) return;
    if (!localTasks) {
      if (current) say('上一份方案已撤下，未提交。', 'hint');
      discard();
      input.value = '';
    }
    say(text, 'agent-user');
    progress(localTasks ? '正在读取任务…' : '正在整理订场条件…');
    try {
      if (localTasks) return await listTasks();
      const messages = [...history.slice(-10), { role: 'user', content: text }];
      const reply = await post('/api/agent', { messages });
      if (reply.action === 'tasks') return await listTasks();
      if (reply.action === 'ask') {
        say(reply.text);
        history = [...messages, { role: 'assistant', content: reply.text }];
      } else {
        const p = reply.params;
        const context = [names[reply.action], p.date, p.window.join('–'), p.courts.join(' › '), p.courtsNeeded + ' 块',
          p.maxPrice ? '原价上限 ' + p.maxPrice + ' 元' : '', reply.timing].filter(Boolean).join('，');
        history = [...messages, { role: 'assistant', content: context }];
        await showDraft(reply);
      }
    } catch (error) {
      say(error.message, 'agent-warn');
    } finally {
      progress();
      input.focus();
    }
  }

  function warn(text) {
    $('agent-error').textContent = text;
    bottom();
  }

  async function run() {
    if (busy || !current) return;
    const { action, params, timing, venue, stadiumId, expiresAt } = current;
    const immediate = action === 'book';
    const order = immediate || $('agent-auto').checked;
    const mobile = $('mobile').value.trim();
    if (!/^1[3-9]\d{9}$/.test(mobile)) return warn('请先在主页面填写有效的预留手机号。');
    if (stadiumId !== state.config?.stadiumId || venue !== state.header?.stadium?.name)
      return warn('场馆已变化，请重新生成方案。');
    const payload = {
      ...params, mobile, confirm: order,
      maxPrice: !order && !$('agent-max').value ? state.config.maxPrice / 100 : Number($('agent-max').value),
    };
    if (action === 'release') payload.fast = order && $('agent-fast').checked;
    const title = [venue, timing, payload.fast ? '极速模式，跳过前置校验' : '', names[action]].filter(Boolean).join('\n');
    if (!confirmBooking(payload, title, {
      cardPay: $('agent-pay').checked, allowFullPrice: false, maxCardPayment: Number($('agent-limit').value),
    }, warn)) return;
    if (expiresAt <= nowMs()) return warn('方案时间已过，请重新指定时间。');

    const summary = $('agent-summary').textContent;
    discard();
    say(summary);
    progress('正在提交…');
    try {
      if (immediate) {
        const data = await post('/api/book', payload);
        const { paid, unknown } = bookingStatus(data);
        if (paid) {
          const payment = data.cardPay?.paid ? data.cardPay.payment : data.order.payment;
          say(`已建单并支付${payment != null ? ' ' + money(payment) : ''}，请在最近订单核对。`);
        } else if (unknown)
          say('已建单，支付结果未知。请先到小程序核对原订单，切勿重复建单或付款。', 'agent-warn');
        else say(`已建单，待付款。请在 ${data.cancelAtText} 前到小程序支付。`);
        loadOrders();
      } else {
        const { task } = await post('/api/task', payload);
        const policy = !task.confirm ? '只探路' : task.cardPay ? `自动建单，扣卡上限 ${money(task.maxCardPayment)}` : '自动建单，手动付款';
        say(`已挂${names[action]}任务 · ${policy}\n${task.releaseText} · 原价上限 ${money(task.maxPrice)}\n任务编号 ${task.id}`);
        loadTasks();
      }
      history = [];
    } catch (error) {
      const reason = error.status ? error.message.replace(/\d{11,}/g, '***') : '未收到有效结果。';
      say(reason + (immediate ? ' 请先到小程序核对原订单，切勿重复建单或付款。' : ' 请先核对任务列表，勿重复提交。'), 'agent-warn');
    } finally {
      progress();
    }
  }

  $('agent-open').onclick = () => { dialog.showModal(); return configure(); };
  $('agent-close').onclick = () => dialog.close();
  dialog.onclose = () => { $('agent-key').value = ''; };
  $('agent-settings').onclick = () => editSettings(true);
  $('agent-cancel').onclick = () => { editSettings(false); bottom(); };
  $('agent-setup').onsubmit = saveSettings;
  $('agent-auto').onchange = $('agent-pay').onchange = syncCard;
  $('agent-run').onclick = run;
  card.onsubmit = e => e.preventDefault();
  function resetChat() {
    discard();
    history = [];
    $('agent-log').replaceChildren();
    input.value = '';
    progress();
    input.focus();
  }
  $('agent-new').onclick = resetChat;
  $('agent-tasks').onclick = () => chat('查看当前任务', true);
  $('agent-compose').onsubmit = e => {
    e.preventDefault();
    return chat(input.value.trim());
  };
  input.onkeydown = e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $('agent-compose').requestSubmit();
    }
  };
  for (const button of dialog.querySelectorAll('[data-example]')) {
    button.onclick = () => { input.value = button.dataset.example; input.focus(); };
  }
})();
