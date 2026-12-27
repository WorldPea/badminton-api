// 任务、订单和账号信息只在本地页面展示，不加入模型上下文。
(() => {
  const dialog = $('agent');
  const input = $('agent-input');
  const card = $('agent-card');
  const review = $('agent-review');
  const names = { preview: '试算', book: '立即订场', release: '定时抢场', watch: '捡漏' };
  const grants = ['agent-auto', 'agent-fast', 'agent-pay'];
  const post = (path, body, headers) => api(path, { method: 'POST', body: JSON.stringify(body), ...(headers ? { headers } : {}) });
  // 会话标识只留在本页内存。浏览器无法生成安全随机数时不带标识，沿用无会话的请求方式。
  const newSession = () => globalThis.crypto?.randomUUID?.();
  let session = newSession();
  let history = [];
  let current = null;
  let busy = false;
  // 正在处理的流式对话。建单和挂任务不会放在这里，所以提交过程中没有“停止”。
  let pending = null;
  const live = $('agent-live');
  const stopButton = $('agent-stop');
  const scrollBox = $('agent-scroll');
  const toBottom = $('agent-to-bottom');
  const stages = { accepted: '正在解析需求…', model: '正在等待模型回复…', inventory: '正在查询场次…', quote: '正在查询卡价…' };

  function scrollGap() {
    return (scrollBox.scrollHeight || 0) - (scrollBox.scrollTop || 0) - (scrollBox.clientHeight || 0);
  }

  function nearBottom() {
    return scrollGap() < 80;
  }

  function syncToBottom() {
    if (!toBottom) return;
    const overflow = (scrollBox.scrollHeight || 0) - (scrollBox.clientHeight || 0) > 40;
    toBottom.hidden = !overflow || scrollGap() < 80;
  }

  function bottom(force = true, smooth = false) {
    if (!force && !nearBottom()) return syncToBottom();
    if (smooth && scrollBox.scrollTo) scrollBox.scrollTo({ top: scrollBox.scrollHeight, behavior: 'smooth' });
    else scrollBox.scrollTop = scrollBox.scrollHeight;
    syncToBottom();
  }

  function resizeInput() {
    if (!input.style) return;
    input.style.height = 'auto';
    if (input.scrollHeight) input.style.height = Math.min(input.scrollHeight, 120) + 'px';
  }

  function say(text, className = '') {
    const follow = className === 'agent-user' || nearBottom();
    const line = document.createElement('div');
    line.className = className;
    line.textContent = text;
    $('agent-log').appendChild(line);
    bottom(follow);
  }

  function progress(text = '') {
    const follow = nearBottom();
    busy = Boolean(text);
    $('agent-progress').textContent = text;
    for (const id of ['agent-new', 'agent-tasks', 'agent-send']) $(id).disabled = busy;
    $('agent-start').hidden = $('agent-log').childElementCount > 0;
    bottom(follow);
  }

  function discard() {
    current = null;
    review.hidden = true;
    review.onclick = null;
    card.hidden = true;
    card.reset();
    $('agent-error').textContent = '';
  }

  function resetChat() {
    history = [];
    session = newSession();
  }

  /** 实时进度和文字只用于展示，返回的最终结果才算数。 */
  function showEvent(event, data) {
    const follow = nearBottom();
    if (event === 'delta') {
      live.textContent += data.text;
      live.hidden = false;
    }
    const text = event === 'delta' ? '正在生成回答…' : stages[data.stage];
    if (text) $('agent-progress').textContent = text;
    bottom(follow);
  }

  function streaming(on) {
    stopButton.hidden = !on;
    stopButton.disabled = false;
    $('agent-send').hidden = on;
    live.textContent = '';
    live.hidden = true;
  }

  async function ask(messages) {
    const headers = session ? { 'X-Agent-Session': session } : undefined;
    // api() 的默认请求头会被整体替换，需一并写上 Content-Type。
    if (!globalThis.streamAgent)
      return post('/api/agent', { messages }, headers && { 'Content-Type': 'application/json', ...headers });
    const request = pending = { controller: new AbortController(), started: false, stopping: undefined };
    streaming(true);
    try {
      return await streamAgent('/api/agent', { messages, headers, signal: request.controller.signal, onEvent(event, data) {
        request.started = true;
        if (!request.stopping) showEvent(event, data);
      } });
    } catch (error) {
      const stopped = await request.stopping;
      if (stopped) throw Object.assign(new Error('已停止。'), { stopped, partial: live.textContent });
      if (request.stopping && stopped === undefined)
        throw Object.assign(new Error('已停止，但未能确认服务端是否处理完。'), { lost: true });
      throw error;
    } finally {
      pending = null;
      streaming(false);
    }
  }

  // 有没有停住由服务端判断。确认会话没有写入才算停止，已经处理完时等着收结果。
  // 问不到时先断开，再由 chat() 更换会话，页面和服务端不会各认一份草稿。
  async function requestStop({ controller, started }) {
    // 没有会话标识时，服务端不保存草稿。
    let stopped = session ? undefined : true;
    if (session && started) {
      let timer;
      try {
        stopped = await Promise.race([
          post('/api/agent/stop', { session }).then(reply => reply.stopped, () => undefined),
          new Promise(resolve => { timer = setTimeout(resolve, 3000); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (stopped !== false) controller.abort();
    return stopped;
  }

  function stop() {
    if (!pending || pending.stopping) return;
    stopButton.disabled = true;
    $('agent-progress').textContent = '正在停止…';
    pending.stopping = requestStop(pending);
  }

  // 查询打断后保留方案和填写的原价上限，建单、极速和扣卡须重新勾选。
  function restore({ draft, max, granted }) {
    if (granted) say('方案已保留，建单、极速和扣卡授权需重新勾选。', 'hint');
    discard();
    current = draft;
    $('agent-max').value = max;
    card.hidden = false;
    syncCard();
    bottom(true);
  }

  // 取消、退款只定位到原页面，确认和执行仍使用原有流程。
  function reviewAt(label, locate) {
    review.hidden = false;
    review.textContent = label;
    review.onclick = () => {
      if (busy) return;
      dialog.close();
      locate().scrollIntoView({ block: 'center' });
    };
  }

  async function listTasks(date, cancel = false) {
    const { tasks: all } = await api('/api/tasks');
    const tasks = all.filter(t => !date || t.date === date);
    const pending = tasks.filter(needsAttention);
    const active = tasks.filter(isActiveTask);
    const lines = pending.map(t => cancelUnconfirmed(t) ? `${t.date} · ${t.message}`
      : `${t.date} · ${t.paymentUnknown ? '支付' : '建单'}结果未知，请先核对原订单，勿重复提交。`);
    lines.push((date ? date + ' · ' : '') + (active.length ? `当前有 ${active.length} 个进行中的任务` : '当前没有等待或运行中的任务。'));
    for (const task of active) {
      const watch = task.mode === 'watch';
      const when = watch ? `盯到 ${clockText(task.until, true)}` : `${clockText(task.releaseAt, true)} 开抢`;
      const policy = !task.confirm ? '只探路' : task.cardPay ? '允许扣卡' : '建单后手动付款';
      const plan = task.plan;
      const courts = plan.choices ? '按指定组合' : `${isFlexPlan(plan) ? '优先两块，允许一块' : plan.courtsNeeded + ' 块'} · ${plan.courts.join(' › ')}`;
      lines.push(`${task.date} · ${watch ? '捡漏' : '定时'} · ${when}\n${plan.windows.map(windowText).join(' / ')} · ${policy}\n${courts}`);
    }
    say(lines.join('\n\n'));
    if (!cancel || !active.length) return;
    if (active.length !== 1 || active[0].creatingAt) return say('存在多个任务或正在建单，请到任务列表逐一核对。未取消任务。');
    const task = active[0];
    say('尚未取消。请在任务列表核对后点击取消。');
    reviewAt('去核对待取消的任务', () => {
      setBookMode(task.mode === 'watch' ? 'watch' : 'schedule');
      return document.querySelector(`[data-task="${CSS.escape(task.id)}"]`) || $('tasks-panel');
    });
  }

  async function listOrders(date, refund) {
    const data = await api('/api/orders');
    if (!data.account) return say('无法核对当前账号，请先检查登录态。');
    const orders = data.orders.filter(o => o.account === data.account && (!date || o.date === date));
    if (!orders.length) return say('最近的本地记录中没有匹配当前账号和日期的订单。');
    const lines = orders.map(o => {
      const live = state.orderLive.get(o.orderId)?.order;
      const status = live ? '上次同步为' + liveStatus(live).text
        : o.cardPay?.unknown ? '支付结果未知，请先核对原单' : '建单时为' + orderStatus(o.status).text;
      return `${o.date} · ${o.window.join('–')} · ${o.courts.join('、')} · ${status}`;
    });
    say(lines.join('\n'));
    if (!refund) return;
    if (orders.length === 1) {
      const { order, items } = await api('/api/refund/preview?id=' + encodeURIComponent(orders[0].orderId));
      if (order.status !== 'PAID' || isTerminalOrder(order)) return say('订单当前为' + liveStatus(order).text + '，未申请退款。');
      const refundable = items.filter(i => i.refundStatus === 'NONE');
      if (!refundable.length) return say('当前没有可退场次。');
      say(`预计可退 ${money(refundable.reduce((sum, i) => sum + i.refundMoney, 0))}，提交前须重新核对。未申请退款。`);
    } else say('当天有多张订单，请先选择要处理的原订单。未申请退款。');
    reviewAt('去最近订单核对', () => $('orders'));
  }

  // 普通回答由模型自由生成，只展示文字，不触发查询或交易，也不代表实际执行状态。
  function showText(text) {
    if (typeof text !== 'string' || !text.trim()) return say('未收到有效回答，请重新描述。未执行交易。', 'agent-warn');
    say(text);
  }

  async function showLocalView({ action, date }) {
    if (action === 'tasks' || action === 'cancelTaskPreview') return listTasks(date, action === 'cancelTaskPreview');
    if (action === 'orders' || action === 'refundPreview') return listOrders(date, action === 'refundPreview');
    if (action === 'login') {
      try {
        const { credentials } = await api('/api/state');
        return say(credentials ? '已通过场馆查询，当前登录态可用。' : '没有登录态，请先登录。');
      } catch {
        return say('当前无法通过场馆查询验证登录态，请检查登录和网络。');
      }
    }
    if (action === 'stadium') {
      const { stadium } = state.header || await api('/api/state');
      return say([stadium.name, stadium.address, stadium.workdayTime && '工作日 ' + stadium.workdayTime,
        stadium.weekendTime && '周末 ' + stadium.weekendTime].filter(Boolean).join('\n'));
    }
    if (action === 'rules') {
      const cfg = state.config;
      return say('每次选一个连续整点时段，每块全程同场，需凑足指定块数。任务默认只探路，自动建单和扣卡须分别确认。' +
        (cfg ? `\n本机默认提前 ${cfg.release.daysBefore} 天 ${cfg.release.time} 开抢，原价上限 ${money(cfg.maxPrice)}。` : '') +
        '\n捡漏默认工作日在开场前 24 小时 10 分钟截止，周末按最后一小时开场前 24 小时截止。已过默认截止则盯到开场。');
    }
    throw new Error('未能识别操作，请重新描述。');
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
    bottom(nearBottom());
  }

  function showDraft(draft) {
    const { action, timing, params, inventory } = draft;
    const { date, window, courts, courtsNeeded } = params;
    const venue = state.header?.stadium?.name;
    if (!venue || state.config?.stadiumId !== draft.stadiumId) throw new Error('请先刷新主页面，核对登录态和场馆。');
    const summary = [
      `${names[action]} · ${date} ${weekday(date)} · ${window.join('–')}`,
      venue, `${courtsNeeded} 块 · 全程同场 · ${courts.join(' › ')}`,
    ];
    if (timing) summary.push(timing);
    if (!inventory && (action === 'preview' || action === 'book')) throw new Error('未收到试算结果，请重新查询。');
    if (inventory) {
      const { status, available, selected, totalPrice, cardPrice } = inventory;
      if (action !== 'book') summary.push(`全程可订 ${available.length} 块${available.length ? ' · ' + available.join('、') : ''}`);
      if (status === 'notOnSale') summary.push('所选场次尚未全部开售。');
      if (status === 'insufficient') summary.push(`凑不够 ${courtsNeeded} 块，保留原条件。`);
      if (selected.length) summary.push(`${action === 'book' ? '仅订' : '试算命中'} ${selected.join('、')} · 原价合计 ${money(totalPrice)}`);
      if (cardPrice !== undefined) summary.push(cardPrice == null ? '未获取到合格的储值卡报价。'
        : `储值卡试算 ${money(cardPrice)} · 约 ${+(10 * cardPrice / totalPrice).toFixed(2)} 折，试算不扣款。`);
      if (status === 'overBudget') return say(summary.join('\n') + '\n超过原价上限。未建单。', 'agent-warn');
      if (action === 'preview') return say(summary.join('\n') + '\n仅试算，未锁场。');
    }
    if (action === 'book') {
      const { selected, totalPrice } = inventory;
      if (inventory.status !== 'available' || !Number.isSafeInteger(totalPrice) || totalPrice <= 0 ||
          new Set(selected).size !== courtsNeeded || selected.length !== courtsNeeded || selected.some(c => !courts.includes(c)) ||
          (params.maxPrice != null && totalPrice / 100 > params.maxPrice)) throw new Error('试算结果与条件不符，请重新核对。');
      // 复查库存时只允许试算命中的场地，缺任意一块即失败。
      summary.push('尚未锁场，提交时会复查这组场地。');
      draft = { ...draft, params: { ...params, courts: selected, maxPrice: params.maxPrice ?? totalPrice / 100 } };
    }
    if (draft.expiresAt <= nowMs()) throw new Error('方案时间已过，请重新指定时间。');
    current = { ...draft, venue };
    $('agent-summary').textContent = summary.join('\n');
    $('agent-max').value = current.params.maxPrice ?? '';
    $('agent-max').placeholder = `建单必填，最高 ${money(state.config.maxPrice)}`;
    card.hidden = false;
    syncCard();
    bottom(true);
  }

  // 手改的原价上限先写回服务端草稿和对话文字，之后只改其他条件时才不会恢复成旧值。
  async function syncMaxPrice() {
    const typed = $('agent-max').value;
    if (!current || typed === '' || Number(typed) === current.params.maxPrice) return;
    const maxPrice = Number(typed);
    if (session) await post('/api/agent/max-price', { session, maxPrice });
    current.params = { ...current.params, maxPrice };
    const last = history.at(-1);
    last.content = last.content.replace(/，原价上限 [\d.]+ 元|$/, `，原价上限 ${maxPrice} 元`);
  }

  async function chat(text, localTasks = false) {
    if (busy || !text) return;
    if (!localTasks) {
      progress('正在核对方案…');
      try {
        await syncMaxPrice();
      } catch (error) {
        progress();
        return warn(error.message);
      }
    }
    const previous = current && { draft: current, max: $('agent-max').value, granted: grants.some(id => $(id).checked) };
    if (!localTasks) {
      discard();
      input.value = '';
      resizeInput();
    }
    say(text, 'agent-user');
    progress(localTasks ? '正在读取任务…' : '正在解析需求，按需查询场次…');
    try {
      if (localTasks) {
        if (previous) restore(previous);
        return await listTasks();
      }
      const messages = [...history.slice(-10), { role: 'user', content: text }];
      let reply;
      let keep = false;
      try {
        reply = await ask(messages);
        // 本地查询和普通回答都不改订场条件，保留上一份方案，也不写入 history。
        keep = reply.action !== 'ask' && !Object.hasOwn(names, reply.action);
      } catch (error) {
        if (error.stopped) {
          keep = true;
          if (error.partial) say(error.partial + '（未完成）');
          if (previous) restore(previous);
        }
        if (error.lost) {
          resetChat();
          error.message += '本次对话已重置，再次提问时请说全条件。';
        }
        throw error;
      } finally {
        if (previous && !keep) say('上一份方案已撤下，未提交。', 'hint');
      }
      if (keep) {
        if (previous) restore(previous);
        if (reply.action === 'text') return showText(reply.text);
        try {
          return await showLocalView(reply);
        } catch {
          return say('未能完成查询，请在主页面核对。未执行交易。', 'agent-warn');
        }
      }
      if (reply.action === 'ask') {
        say(reply.text);
        history = [...messages, { role: 'assistant', content: reply.text }];
      } else {
        const p = reply.params;
        const context = [names[reply.action], p.date, p.window.join('–'), p.courts.join(' › '), p.courtsNeeded + ' 块',
          p.maxPrice ? '原价上限 ' + p.maxPrice + ' 元' : '', reply.timing].filter(Boolean).join('，');
        history = [...messages, { role: 'assistant', content: context }];
        showDraft(reply);
      }
    } catch (error) {
      say(error.message, error.stopped ? 'hint' : 'agent-warn');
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
    // 不论提交结果如何，都不能再接着这份方案改条件。
    resetChat();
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
    } catch (error) {
      const reason = error.status ? error.message.replace(/\d{11,}/g, '***') : '未收到有效结果。';
      say(reason + (immediate ? ' 请先到小程序核对原订单，切勿重复建单或付款。' : ' 请先核对任务列表，勿重复提交。'), 'agent-warn');
    } finally {
      progress();
    }
  }

  $('agent-open').onclick = () => { dialog.showModal(); resizeInput(); input.focus(); bottom(true); };
  $('agent-close').onclick = () => dialog.close();
  scrollBox.addEventListener?.('scroll', syncToBottom, { passive: true });
  if (toBottom) toBottom.onclick = () => bottom(true, true);
  input.addEventListener?.('input', resizeInput);
  $('agent-auto').onchange = $('agent-pay').onchange = syncCard;
  $('agent-run').onclick = run;
  stopButton.onclick = stop;
  card.onsubmit = e => e.preventDefault();
  $('agent-new').onclick = () => {
    discard();
    resetChat();
    $('agent-log').replaceChildren();
    input.value = '';
    resizeInput();
    progress();
    bottom(true);
    input.focus();
  };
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
    button.onclick = () => { input.value = button.dataset.example; resizeInput(); input.focus(); };
  }
})();
