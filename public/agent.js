// 任务、订单和账号信息只在本地页面展示，不加入模型上下文。
(() => {
  const dialog = $('agent');
  const input = $('agent-input');
  const card = $('agent-card');
  const review = $('agent-review');
  const choicesBox = $('agent-choices');
  const names = { preview: '试算', book: '立即订场', release: '定时抢场', watch: '捡漏' };
  const grants = ['agent-auto', 'agent-fast', 'agent-pay', 'agent-allow-full', 'agent-flex', 'agent-replace'];
  const storageKey = 'badminton.agent.state.v1';
  const withdrawn = '上一份方案已撤下，未提交。';
  const choiceIdPattern = /^[\w:-]{1,64}$/;
  const post = (path, body, headers) => api(path, { method: 'POST', body: JSON.stringify(body), ...(headers ? { headers } : {}) });
  // 会话标识只留在本页内存或同标签页 sessionStorage。浏览器无法生成安全随机数时不带标识，沿用无会话的请求方式。
  const newSession = () => globalThis.crypto?.randomUUID?.();
  let session = newSession();
  let history = [];
  let current = null;
  let resumed = false;
  let priceWrite;
  let generation = 0;
  let closedCount = 0;
  let activeScope = state.header?.agentScope;
  let activeStadiumId = state.config?.stadiumId;
  let choiceBatch = null;
  let restoredOnce = false;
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

  function readSaved() {
    try {
      const raw = globalThis.sessionStorage?.getItem?.(storageKey);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function clearSaved() {
    try { globalThis.sessionStorage?.removeItem?.(storageKey); } catch {}
  }

  // 页面缓存只用来找回同一会话。恢复内容一律由服务端重新核对。
  function persistState() {
    try {
      if (!globalThis.sessionStorage || !session) return;
      if (priceWrite || (!history.length && !current && !resumed)) return clearSaved();
      if (current && String(current.params.maxPrice ?? '') !== String($('agent-max').value) &&
          Number($('agent-max').value) !== current.params.maxPrice) return clearSaved();
      globalThis.sessionStorage.setItem(storageKey, JSON.stringify({ session, stadiumId: state.config?.stadiumId }));
    } catch {}
  }

  function clearContents(box) {
    if (!box) return;
    if (box.replaceChildren) box.replaceChildren();
    else box.textContent = '';
  }

  function clearChoices() {
    choiceBatch = null;
    if (!choicesBox) return;
    clearContents(choicesBox);
    choicesBox.hidden = true;
  }

  // 只有同一时段的早晚两种解释可直接发送。不能把任意回复文字做成操作按钮。
  function validChoices(options) {
    if (!Array.isArray(options) || options.length !== 2) return false;
    for (const opt of options) {
      if (!opt || Object.keys(opt).length !== 3 || typeof opt.text !== 'string' ||
          typeof opt.choiceId !== 'string' || !choiceIdPattern.test(opt.choiceId)) return false;
    }
    const [am, pm] = options;
    const range = /^(08|09|10):00–(09|10|11):00$/.exec(am.text);
    return range && range[1] < range[2] && am.choiceId !== pm.choiceId &&
      am.label === '上午 ' + am.text && pm.label === '晚上 ' + pm.text &&
      pm.text === (Number(range[1]) + 12) + ':00–' + (Number(range[2]) + 12) + ':00';
  }

  function selectChoice(batch, opt) {
    if (busy || choiceBatch !== batch) return;
    if (batch.stadiumId !== state.config?.stadiumId || batch.session !== session) {
      clearChoices();
      return;
    }
    if (input.value.trim()) {
      say('输入框有未发送内容，请先清空或编辑后再发。', 'hint');
      input.focus();
      return;
    }
    // 无法生成会话标识时无法安全绑定后端批次，改为回填输入框由用户手动确认发送。
    if (!session) {
      clearChoices();
      input.value = opt.text;
      resizeInput();
      input.focus();
      return;
    }
    return chat(opt.text, false, opt.choiceId);
  }

  function showChoices(options) {
    clearChoices();
    if (!choicesBox?.appendChild || !validChoices(options)) return;
    const batch = { session, stadiumId: state.config?.stadiumId };
    choiceBatch = batch;
    for (const opt of options) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'small ghost';
      btn.textContent = opt.label;
      btn.onclick = () => selectChoice(batch, opt);
      choicesBox.appendChild(btn);
    }
    choicesBox.hidden = false;
    bottom(nearBottom());
  }

  function say(text, className = '') {
    const follow = className === 'agent-user' || nearBottom();
    const line = document.createElement('div');
    line.className = className;
    line.textContent = text;
    $('agent-log').appendChild(line);
    $('agent-start').hidden = $('agent-log').childElementCount > 0;
    bottom(follow);
  }

  function progress(text = '') {
    const follow = nearBottom();
    busy = Boolean(text);
    $('agent-progress').textContent = text;
    for (const id of ['agent-new', 'agent-tasks', 'agent-send']) $(id).disabled = busy;
    if ($('agent-manage-pref')) $('agent-manage-pref').disabled = busy;
    if ($('agent-episodes')) $('agent-episodes').disabled = busy;
    $('agent-start').hidden = $('agent-log').childElementCount > 0;
    bottom(follow);
  }

  function discard() {
    current = null;
    clearChoices();
    review.hidden = true;
    review.onclick = null;
    card.hidden = true;
    card.reset();
    for (const id of grants) if ($(id)) $(id).checked = false;
    if ($('agent-limit')) $('agent-limit').value = '';
    $('agent-error').textContent = '';
  }

  function resetChat() {
    globalThis.preferencePanel?.reset();
    globalThis.episodePanel?.reset();
    history = [];
    resumed = false;
    priceWrite = undefined;
    clearChoices();
    session = newSession();
    clearSaved();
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

  async function ask(messages, choice = undefined) {
    const headers = session ? { 'X-Agent-Session': session } : undefined;
    if (headers && state.header?.agentScope) headers['X-Agent-Scope'] = state.header.agentScope;
    // api() 的默认请求头会被整体替换，需一并写上 Content-Type。
    if (!globalThis.streamAgent) {
      try {
        return await post('/api/agent', { messages, choice }, headers && { 'Content-Type': 'application/json', ...headers });
      } catch (error) {
        if (!error?.status) throw Object.assign(new Error(error?.message || '请求失败，请检查服务和网络后重试。'), { lost: true });
        throw error;
      }
    }
    const request = pending = { controller: new AbortController(), started: false, stopping: undefined };
    streaming(true);
    try {
      return await streamAgent('/api/agent', { messages, choice, headers, signal: request.controller.signal, onEvent(event, data) {
        request.started = true;
        if (pending === request && !request.stopping) showEvent(event, data);
      } });
    } catch (error) {
      const stopped = await request.stopping;
      if (stopped) throw Object.assign(new Error('已停止。'), { stopped, partial: live.textContent });
      if (request.stopping && stopped === undefined)
        throw Object.assign(new Error('已停止，但未能确认服务端是否处理完。'), { lost: true });
      throw error;
    } finally {
      if (pending === request) {
        pending = null;
        streaming(false);
      }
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
    clearChoices();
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

  async function listTasks(stale, date, cancel = false) {
    const { tasks: all } = await api('/api/tasks');
    if (stale()) return;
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

  async function listOrders(stale, date, refund) {
    const data = await api('/api/orders');
    if (stale()) return;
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
      const { order, items } = await fetchCheckedOrder('/api/refund/preview', orders[0].orderId);
      if (stale()) return;
      if (order.status !== 'PAID' || isTerminalOrder(order)) return say('订单当前为' + liveStatus(order).text + '，未申请退款。');
      const refundable = items.filter(i => i.refundStatus === 'NONE');
      if (!refundable.length) return say('当前没有可退场次。');
      say(`预计可退 ${money(refundable.reduce((sum, i) => sum + i.refundMoney, 0))}，提交前须重新核对。未申请退款。`);
    } else say('当天有多张订单，请先选择要处理的原订单。未申请退款。');
    reviewAt('去最近订单核对', () => $('orders'));
  }

  // 普通回答由模型自由生成，只展示文字，不触发查询或交易，也不代表实际执行状态。
  function showText(text) {
    if (typeof text !== 'string' || !text.trim()) {
      say('未收到有效回答，请重新描述。未执行交易。', 'agent-warn');
      return false;
    }
    say(text);
    return true;
  }

  async function showLocalView({ action, date }, stale) {
    if (action === 'tasks' || action === 'cancelTaskPreview') return listTasks(stale, date, action === 'cancelTaskPreview');
    if (action === 'orders' || action === 'refundPreview') return listOrders(stale, date, action === 'refundPreview');
    if (action === 'login') {
      try {
        const { credentials } = await api('/api/state');
        if (stale()) return;
        return say(credentials ? '已通过场馆查询，当前登录态可用。' : '没有登录态，请先登录。');
      } catch {
        if (stale()) return;
        return say('当前无法通过场馆查询验证登录态，请检查登录和网络。');
      }
    }
    if (action === 'stadium') {
      const { stadium } = state.header || await api('/api/state');
      if (stale()) return;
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

  function waitingTasksOf(date) {
    if (globalThis.bookingWorkbench?.findWaitingTasks) return globalThis.bookingWorkbench.findWaitingTasks(date);
    return (state.tasks || []).filter(t => t.date === date && t.status === 'waiting' && !t.creatingAt);
  }

  function syncCard() {
    if (!current) return;
    const immediate = current.action === 'book';
    const order = immediate || $('agent-auto').checked;
    $('agent-auto-row').hidden = immediate;

    const canFlex = !immediate && Boolean(current.params.zoneFirst) && current.params.courtsNeeded === 2;
    if ($('agent-flex-row')) {
      $('agent-flex-row').hidden = !canFlex;
      if (!canFlex && $('agent-flex')) $('agent-flex').checked = false;
    }
    const flexOn = canFlex && Boolean($('agent-flex')?.checked);

    const waitingSameDay = !immediate ? waitingTasksOf(current.params.date) : [];
    const replaceable = current.action === 'release' && flexOn &&
      waitingSameDay.filter(t => t.mode !== 'watch').length === 1
      ? waitingSameDay.find(t => t.mode !== 'watch') : null;
    if ($('agent-replace-row')) {
      $('agent-replace-row').hidden = !replaceable;
      if (!replaceable && $('agent-replace')) $('agent-replace').checked = false;
      if (replaceable && $('agent-replace-label')) {
        $('agent-replace-label').textContent = `替换同日等待中的原任务（${replaceable.id}）`;
      }
    }

    $('agent-fast-row').hidden = !order || current.action !== 'release';
    if ($('agent-fast-row').hidden) $('agent-fast').checked = false;
    $('agent-pay-row').hidden = !order || !state.config.cardPay;
    if ($('agent-pay-row').hidden) $('agent-pay').checked = false;
    const pay = $('agent-pay').checked;
    $('agent-limit-row').hidden = !pay;
    if ($('agent-allow-full-row')) {
      $('agent-allow-full-row').hidden = !pay;
      if (!pay && $('agent-allow-full')) $('agent-allow-full').checked = false;
    }
    if (!pay) $('agent-limit').value = '';
    const allowFull = pay && Boolean($('agent-allow-full')?.checked);
    const conflictHint = !replaceable && waitingSameDay.length
      ? '（注意：同日已有等待中的任务，可直接填入主表单或先去任务列表核对）' : '';
    $('agent-policy').textContent = (!order ? '仅探路，命中时记录结果，不建单、不扣款。'
      : pay ? (allowFull ? '无合格卡价时改按原价建待付款单。扣款上限不能超过整单原价上限。'
        : '无合格卡价时不建单。扣款上限不能超过整单原价上限。')
      : '按原价建待付款单，需自行在小程序付款。') + conflictHint;
    const replacing = replaceable && Boolean($('agent-replace')?.checked);
    const action = immediate ? '立即建单' : replacing ? (order ? '替换并挂自动建单任务' : '替换并挂只探路任务')
      : order ? '挂自动建单任务' : '挂只探路任务';
    $('agent-run').textContent = action + (pay ? '并授权扣卡' : '');
    $('agent-run').className = order ? 'danger' : 'primary';
    bottom(nearBottom());
  }

  function showDraft(draft) {
    const { action, timing, params, inventory } = draft;
    const { date, window, windows, courts, courtsNeeded } = params;
    const venue = state.header?.stadium?.name;
    if (!venue || state.config?.stadiumId !== draft.stadiumId) throw new Error('请先刷新主页面，核对登录态和场馆。');
    const slotLabel = (windows?.length ? windows : [window]).map(w => w.join('–')).join(' › ');
    const summary = [
      `${names[action]} · ${date} ${weekday(date)} · ${slotLabel}`,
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
      if (status === 'overBudget') {
        say(summary.join('\n') + '\n超过原价上限。未建单。', 'agent-warn');
        persistState();
        return;
      }
      if (action === 'preview') {
        say(summary.join('\n') + '\n仅试算，未锁场。');
        persistState();
        return;
      }
    }
    if (action === 'book') {
      const { selected, totalPrice } = inventory;
      if (inventory.status !== 'available' || !Number.isSafeInteger(totalPrice) || totalPrice <= 0 ||
          new Set(selected).size !== courtsNeeded || selected.length !== courtsNeeded || selected.some(c => !courts.includes(c)) ||
          (params.maxPrice != null && totalPrice / 100 > params.maxPrice)) throw new Error('试算结果与条件不符，请重新核对。');
      // 复查库存时只允许试算命中的场地，缺任意一块即失败。
      summary.push('尚未锁场，提交时会复查这组场地。');
      draft = { ...draft, params: { ...params, courts: selected } };
    }
    if (draft.expiresAt <= nowMs()) throw new Error('方案时间已过，请重新指定时间。');
    current = { ...draft, venue };
    $('agent-summary').textContent = summary.join('\n');
    $('agent-max').value = current.params.maxPrice ?? '';
    $('agent-max').placeholder = `建单必填，最高 ${money(state.config.maxPrice)}`;
    card.hidden = false;
    syncCard();
    persistState();
    bottom(true);
  }

  function forgetPage() {
    discard();
    resetChat();
    clearContents($('agent-log'));
    input.value = '';
    $('agent-start').hidden = false;
  }

  // 空输入与未编辑不同。失去焦点和发下一句可能同时触发，按顺序只写一次。
  async function syncMaxPrice() {
    const draft = current;
    if (!draft) return;
    while (priceWrite) await priceWrite;
    if (draft !== current) return;
    const field = $('agent-max');
    if (field.validity?.badInput) throw new Error('请检查整单原价上限。');
    const maxPrice = field.value === '' ? null : Number(field.value);
    if (maxPrice === (draft.params.maxPrice ?? null)) return;
    if (maxPrice !== null && (!Number.isFinite(maxPrice) || maxPrice <= 0 || Math.round(maxPrice * 100) / 100 !== maxPrice ||
        maxPrice > state.config.maxPrice / 100)) throw new Error('请检查整单原价上限。');
    if (session) {
      const write = priceWrite = post('/api/agent/max-price', { session, maxPrice, revision: draft.revision });
      try { await write; } finally { if (priceWrite === write) priceWrite = undefined; }
    }
    if (current !== draft) return;
    current.params = { ...current.params, maxPrice: maxPrice ?? undefined };
    const last = history.at(-1);
    if (last) last.content = last.content.replace(/，原价上限 [\d.]+ 元|$/, maxPrice === null ? '' : `，原价上限 ${maxPrice} 元`);
  }

  async function chat(text, localTasks = false, choice = undefined) {
    if (busy || !text) return;
    clearChoices();
    const turn = generation;
    const closed = closedCount;
    const requestSession = session;
    const stadiumId = state.config?.stadiumId;
    const stale = () => turn !== generation || session !== requestSession || stadiumId !== state.config?.stadiumId;
    if (!localTasks) {
      progress('正在核对方案…');
      if (current) clearSaved();
      try {
        await syncMaxPrice();
        if (stale()) return;
      } catch (error) {
        if (turn !== generation) return;
        progress();
        if (stale()) return;
        if (/已失效/.test(error.message)) {
          forgetPage();
          return say(error.message, 'hint');
        }
        return warn(error.message);
      }
    }
    const previous = current && { draft: current, max: $('agent-max').value, granted: grants.some(id => $(id).checked) };
    const prevHistory = history;
    if (!localTasks) {
      discard();
      clearSaved();
      input.value = '';
      resizeInput();
    }
    say(text, 'agent-user');
    progress(localTasks ? '正在读取任务…' : '正在解析需求，按需查询场次…');
    try {
      if (localTasks) {
        if (previous) restore(previous);
        return await listTasks(stale);
      }
      const messages = [...history.slice(-10), { role: 'user', content: text }];
      let reply;
      let keep = false;
      try {
        reply = await ask(messages, choice);
        if (stale()) return;
        // 本地查询和普通回答都不改订场条件，保留上一份方案，也不写入 history。
        keep = reply.action !== 'ask' && !Object.hasOwn(names, reply.action);
      } catch (error) {
        if (stale()) return;
        if (error.stopped) {
          keep = true;
          if (error.partial) say(error.partial + '（未完成）');
          if (previous) restore(previous);
        }
        if (error.lost) {
          resetChat();
          if (requestSession) error.message += '本次对话已重置，再次提问时请说全条件。';
        }
        throw error;
      } finally {
        if (previous && !keep && !stale()) say(withdrawn, 'hint');
      }
      if (keep) {
        if (previous) restore(previous);
        if (reply.action === 'episodes') {
          if (closed === closedCount) globalThis.episodePanel.open(reply.data);
        } else if (reply.action === 'preferences') {
          if (closed === closedCount) globalThis.preferencePanel.open(reply.data);
        } else if (reply.action === 'text') {
          showText(reply.text);
        } else {
          try {
            await showLocalView(reply, stale);
          } catch {
            if (stale()) return;
            say('未能完成查询，请在主页面核对。未执行交易。', 'agent-warn');
          }
        }
        if (!stale()) persistState();
        return;
      }
      if (reply.action === 'ask') {
        const expired = typeof reply.text === 'string' && /已失效/.test(reply.text);
        if (expired || reply.cleared) {
          forgetPage();
          say(reply.text, 'hint');
          return;
        }
        if (previous) say('可继续补充条件，或点“新对话”重新开始。', 'hint');
        if (typeof reply.summary === 'string' && reply.summary) say('已记住：' + reply.summary, 'hint');
        if (!previous || reply.text !== withdrawn) say(reply.text);
        history = [...messages, { role: 'assistant', content: reply.text }];
        if (reply.options !== undefined) showChoices(reply.options);
        persistState();
      } else {
        const p = reply.params;
        const slotSummary = (p.windows ?? [p.window]).map(w => w.join('–')).join(' › ');
        const context = [names[reply.action], p.date, slotSummary, p.courts.join(' › '), p.courtsNeeded + ' 块',
          p.maxPrice ? '原价上限 ' + p.maxPrice + ' 元' : '', reply.timing].filter(Boolean).join('，');
        history = [...messages, { role: 'assistant', content: context }];
        showDraft(reply);
      }
    } catch (error) {
      if (turn !== generation) return;
      if (!localTasks && !error.lost) {
        history = prevHistory;
        if (error.message.includes('已保留本次条件')) resumed = true;
        persistState();
      }
      say(error.message, error.stopped ? 'hint' : 'agent-warn');
    } finally {
      if (turn === generation) {
        progress();
        if (!$('pref-panel')?.open && !$('episode-panel')?.open) input.focus();
      }
    }
  }

  function warn(text) {
    $('agent-error').textContent = text;
    bottom();
  }

  async function verifyCard(draft, fill) {
    const turn = generation;
    progress('正在核对本次方案…');
    try {
      await syncMaxPrice();
      if (current !== draft) return false;
      if (fill) {
        const checked = await post('/api/agent/session', { action: 'check', session, revision: draft.revision });
        if (!checked.valid) throw new Error('方案已失效');
      }
      return current === draft;
    } catch (error) {
      if (current !== draft) return false;
      if (/已失效/.test(error.message)) {
        forgetPage();
        say('方案已失效，请重新说明条件。', 'hint');
      } else warn('未能核对本次方案，请检查原价上限和连接。未提交或回填。');
      return false;
    } finally {
      if (turn === generation) progress();
    }
  }

  async function run() {
    if (busy || !current) return;
    const turn = generation;
    if (current.revision && !await verifyCard(current, false)) return;
    const { action, params, timing, venue, stadiumId, expiresAt } = current;
    const immediate = action === 'book';
    const order = immediate || $('agent-auto').checked;
    const mobile = $('mobile').value.trim();
    if (!/^1[3-9]\d{9}$/.test(mobile)) return warn('请先在主页面填写有效的预留手机号。');
    if (stadiumId !== state.config?.stadiumId || venue !== state.header?.stadium?.name)
      return warn('场馆已变化，请重新生成方案。');
    const { window: singleWindow, windows: multiWindows, ...restParams } = params;
    const slotPayload = multiWindows?.length ? { windows: multiWindows } : { window: singleWindow };
    const flexEnabled = !immediate && Boolean(params.zoneFirst) && params.courtsNeeded === 2 && Boolean($('agent-flex')?.checked);
    if (params.zoneFirst && params.courtsNeeded === 2 && !flexEnabled)
      return warn('此定时多时段模式不支持固定两块。可改为单时段或捡漏，未提交任务。');
    const waitingSameDay = !immediate && current.action === 'release' && flexEnabled
      ? waitingTasksOf(params.date).filter(t => t.mode !== 'watch') : [];
    const replaceId = waitingSameDay.length === 1 && Boolean($('agent-replace')?.checked) ? waitingSameDay[0].id : undefined;
    const payload = {
      ...restParams, ...slotPayload, mobile, confirm: order,
      ...(flexEnabled ? { allowSingleFallback: true } : {}),
      ...(replaceId ? { replaceId } : {}),
      maxPrice: !order && !$('agent-max').value ? state.config.maxPrice / 100 : Number($('agent-max').value),
    };
    if (session && current.revision) payload.agentDraft = { session, revision: current.revision };
    if (action === 'release') payload.fast = order && $('agent-fast').checked;
    const title = [venue, timing, payload.fast ? '极速模式，跳过前置校验' : '',
      replaceId ? `替换原等待任务 ${replaceId}` : '', names[action]].filter(Boolean).join('\n');
    if (!confirmBooking(payload, title, {
      cardPay: $('agent-pay').checked,
      allowFullPrice: Boolean($('agent-allow-full')?.checked),
      maxCardPayment: Number($('agent-limit').value),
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
        if (turn !== generation) return;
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
        if (turn !== generation) return;
        const policy = !task.confirm ? '只探路' : task.cardPay ? `自动建单，扣卡上限 ${money(task.maxCardPayment)}` : '自动建单，手动付款';
        say(`已挂${names[action]}任务 · ${policy}\n${task.releaseText} · 原价上限 ${money(task.maxPrice)}\n任务编号 ${task.id}`);
        loadTasks();
      }
    } catch (error) {
      if (turn !== generation) return;
      const reason = error.status ? error.message.replace(/\d{11,}/g, '***') : '未收到有效结果。';
      say(reason + (immediate ? ' 请先到小程序核对原订单，切勿重复建单或付款。' : ' 请先核对任务列表，勿重复提交。'), 'agent-warn');
    } finally {
      if (turn === generation) progress();
    }
  }

  function invalidate() {
    generation++;
    pending?.controller.abort();
    pending = null;
    streaming(false);
    forgetPage();
    progress();
  }

  async function restoreFromSessionStorage() {
    const stadiumId = state.config?.stadiumId;
    if (stadiumId == null) return;
    const scope = state.header?.agentScope;
    const changed = (activeStadiumId != null && activeStadiumId !== stadiumId) ||
      (activeScope != null && activeScope !== scope);
    activeStadiumId = stadiumId;
    activeScope = scope;
    if (changed) return invalidate();
    if (busy || restoredOnce || current || history.length || resumed || !state.header?.stadium?.name) return;
    const saved = readSaved();
    if (!saved) return clearSaved();
    restoredOnce = true;
    if (!session || saved.stadiumId !== stadiumId || typeof saved.session !== 'string' ||
        !/^[\w-]{16,64}$/.test(saved.session) || Object.keys(saved).some(k => !['session', 'stadiumId'].includes(k)))
      return clearSaved();
    const turn = generation;
    progress('正在核对本次订场条件…');
    try {
      const restored = await post('/api/agent/session', { action: 'restore', session: saved.session });
      if (turn !== generation || state.config?.stadiumId !== stadiumId) return;
      if (restored.expired || typeof restored.summary !== 'string' || !restored.summary) {
        forgetPage();
        return say('上次对话已失效，请重新说明订场条件。', 'hint');
      }
      discard();
      session = saved.session;
      resumed = true;
      say('已恢复本次条件：' + restored.summary + '。未恢复库存、报价或交易授权。', 'hint');
      if (restored.question) say(restored.question);
      if (restored.options) showChoices(restored.options);
      else if (!restored.question) {
        review.hidden = false;
        review.textContent = '按当前条件重新试算';
        review.onclick = () => chat('重新试算');
      }
    } catch {
      if (turn !== generation) return;
      forgetPage();
      say('无法核实上次对话，请重新说明订场条件。', 'hint');
    } finally {
      if (generation === turn) progress();
    }
  }

  function showPreferenceStatus(preferences) {
    const enabled = Object.keys(preferences).length > 0;
    state.header.hasPreferences = enabled;
    $('agent-pref').hidden = !enabled;
  }

  async function memoryRequest(path, fields) {
    const turn = generation;
    const scope = state.header?.agentScope;
    const id = session;
    if (!id || !scope) throw new Error('请先刷新页面，核对登录状态和场馆。');
    const controller = globalThis.AbortController && new AbortController();
    let timer;
    try {
      const data = await Promise.race([
        api(path, {
          method: 'POST', body: JSON.stringify({ ...fields, session: id, scope }), signal: controller?.signal,
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            controller?.abort();
            reject(new Error('核对超时，请重新读取。'));
          }, fields.action === 'reuse' ? 32000 : 10000);
        }),
      ]);
      if (turn !== generation || session !== id || scope !== state.header?.agentScope)
        throw new Error('订场账号或场馆已变化，请重新核对。');
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async function episodes(fields) {
    if (fields.action !== 'reuse') return memoryRequest('/api/agent/episodes', fields);
    if (busy || input.value.trim()) throw Object.assign(new Error('请先处理当前输入，再参考订场经历。'), { status: 400 });
    const turn = generation;
    progress('正在按实订场次重新试算…');
    discard();
    clearSaved();
    try {
      const result = await memoryRequest('/api/agent/episodes', fields);
      if (result.action === 'ask') {
        if (/已失效/.test(result.text)) forgetPage();
        throw Object.assign(new Error(result.text), { status: 400 });
      }
      if (result.action !== 'preview' || result.revision) throw new Error('未收到有效试算。');
      // 不把实订场号、摘要或标识写进后续聊天历史。
      resumed = true;
      showDraft(result);
    } catch (error) {
      if (turn === generation && error.status && !/已失效/.test(error.message)) {
        if (error.message.includes('已保留本次试算条件')) resumed = true;
        persistState();
      }
      throw error;
    } finally {
      if (turn === generation) progress();
    }
  }

  globalThis.bookingAgent = {
    preferences: fields => memoryRequest('/api/agent/preferences', fields),
    episodes,
    showPreferenceStatus,
    onReady: restoreFromSessionStorage,
    invalidate,
    syncTasks: () => { if (current) syncCard(); },
  };

  $('agent-open').onclick = () => {
    restoreFromSessionStorage();
    if (choiceBatch && (choiceBatch.session !== session || choiceBatch.stadiumId !== state.config?.stadiumId)) {
      clearChoices();
    }
    dialog.showModal();
    resizeInput();
    input.focus();
    bottom(true);
  };
  function leaveDialog() {
    closedCount++;
    clearChoices();
  }
  $('agent-close').onclick = () => { leaveDialog(); dialog.close(); };
  dialog.addEventListener?.('cancel', leaveDialog);
  scrollBox.addEventListener?.('scroll', syncToBottom, { passive: true });
  if (toBottom) toBottom.onclick = () => bottom(true, true);
  input.addEventListener?.('input', resizeInput);
  $('agent-max').addEventListener?.('input', clearSaved);
  $('agent-max').addEventListener?.('change', async () => {
    if (!current) return;
    clearSaved();
    const draft = current;
    try {
      await syncMaxPrice();
      if (draft === current && !busy) persistState();
    } catch (error) {
      if (current !== draft) return;
      if (/已失效/.test(error.message)) {
        forgetPage();
        say(error.message, 'hint');
      } else warn(error.message);
    }
  });
  for (const id of ['agent-auto', 'agent-pay', 'agent-allow-full', 'agent-flex', 'agent-replace']) {
    if ($(id)) $(id).onchange = syncCard;
  }
  $('agent-run').onclick = run;
  if ($('agent-fill-form')) {
    $('agent-fill-form').onclick = async () => {
      if (busy || !current) return;
      const draft = current;
      if (draft.expiresAt <= nowMs()) return warn('方案时间已过，请重新指定时间。');
      if (draft.revision && !await verifyCard(draft, true)) return;
      const field = $('agent-max');
      const maxPrice = field.value === '' ? undefined : Number(field.value);
      if (field.validity?.badInput || (maxPrice !== undefined && (!Number.isFinite(maxPrice) ||
          maxPrice <= 0 || Math.round(maxPrice * 100) / 100 !== maxPrice || maxPrice > state.config.maxPrice / 100)))
        return warn('请检查整单原价上限。');
      const copy = { ...draft, params: { ...draft.params, maxPrice } };
      if (globalThis.bookingWorkbench?.fillFromDraft?.(copy)) dialog.close();
    };
  }
  if ($('agent-manage-pref')) {
    $('agent-manage-pref').onclick = () => {
      if (busy) return;
      if (current) restore({ draft: current, max: $('agent-max').value, granted: grants.some(id => $(id).checked) });
      return globalThis.preferencePanel.open();
    };
  }
  if ($('agent-episodes')) {
    $('agent-episodes').onclick = async () => {
      if (busy) return;
      const turn = generation;
      const closed = closedCount;
      if (current) {
        restore({ draft: current, max: $('agent-max').value, granted: grants.some(id => $(id).checked) });
        try { await syncMaxPrice(); }
        catch (error) { if (turn === generation) warn(error.message); return; }
      }
      if (turn === generation && closed === closedCount && !busy) return globalThis.episodePanel.open();
    };
  }
  if ($('agent-pref')) {
    $('agent-pref').onclick = () => {
      if (busy) return;
      const cur = input.value.trim();
      input.value = !cur ? '按老规矩' : /老规矩|习惯|平时那样|常用配置/.test(cur) ? cur : cur + '，按老规矩';
      resizeInput();
      input.focus();
    };
  }
  globalThis.document?.querySelector?.('form[action="/logout"]')?.addEventListener?.('submit', clearSaved);
  stopButton.onclick = stop;
  card.onsubmit = e => e.preventDefault();
  $('agent-new').onclick = () => {
    if (session && state.header?.agentScope) {
      post('/api/agent/session', { action: 'clear', session }).catch(() => {});
    }
    forgetPage();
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
