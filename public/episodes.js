// 经历只在本面板展示。重新试算由服务端按记录标识核对实订场次。
(() => {
  const dialog = $('episode-panel');
  const history = $('episode-history');
  const list = $('episode-list');
  const review = $('episode-review');
  const date = $('episode-date');
  const apply = $('episode-apply');
  const status = $('episode-status');
  const error = $('episode-error');
  const reload = $('episode-reload');
  const toggle = $('episode-toggle');
  const clear = $('episode-clear');
  let generation = 0;
  let busy = false;
  let current;
  let selected;

  function leaveReview() {
    selected = undefined;
    date.value = '';
    apply.disabled = true;
    date.oninput = apply.onclick = null;
    $('episode-actual').textContent = '';
    review.hidden = true;
    history.hidden = !current;
  }

  function discard() {
    current = undefined;
    busy = history.inert = review.inert = false;
    leaveReview();
    toggle.disabled = clear.disabled = reload.hidden = true;
    toggle.onclick = clear.onclick = null;
    list.textContent = status.textContent = error.textContent = $('episode-warning').textContent = '';
  }

  function reset() {
    generation++;
    discard();
    $('episode-scope').textContent = '';
    if (dialog.open) dialog.close();
  }

  async function request(fields) {
    if (busy || !dialog.open) return;
    const turn = generation;
    busy = true;
    reload.hidden = true;
    history.inert = review.inert = true;
    status.textContent = fields.action === 'reuse' ? '正在重新试算…' : '正在核对订场经历…';
    error.textContent = '';
    try {
      const data = await globalThis.bookingAgent.episodes(fields);
      if (turn !== generation) return;
      if (fields.action === 'reuse') return reset();
      render(data);
    } catch (e) {
      if (turn !== generation) return;
      discard();
      error.textContent = e?.status ? e.message : '未能确认处理结果，请重新读取后核对。';
      reload.hidden = false;
    }
  }

  function change(data, action, prompt, id) {
    if (busy || selected || current !== data || !confirm(prompt)) return;
    return request({ action, version: data.version, confirmed: true, ...(id ? { id } : {}) });
  }

  const describe = ({ window, courts }) => window.join('–') + ' · ' + courts.join(' › ') + ' · ' + courts.length + ' 块';

  function validDate() {
    const value = date.value;
    return /^\d{4}-\d{2}-\d{2}$/.test(value) && value >= date.min && Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString().slice(0, 10) === value;
  }

  function choose(data, item) {
    if (busy || selected || data !== current) return;
    const choice = { item };
    selected = choice;
    history.hidden = true;
    status.textContent = '';
    $('episode-actual').textContent = describe(item.actual);
    date.min = state.header?.today || '';
    date.value = data.selected === item.id && data.proposedDate ? data.proposedDate : '';
    date.oninput = () => { apply.disabled = !validDate(); };
    date.oninput();
    apply.onclick = () => {
      if (busy || data !== current || selected !== choice || !validDate()) return;
      return request({ action: 'reuse', id: item.id, date: date.value, version: data.version, confirmed: true });
    };
    review.hidden = false;
    date.focus();
  }

  function child(parent, tag, text = '', className = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    if (tag === 'button') node.type = 'button';
    parent.appendChild(node);
    return node;
  }

  function row(data, item) {
    const card = child(list, 'article', '', item.pending ? 'pending' : item.id === data.selected ? 'selected' : '');
    child(card, 'h3', item.date + ' · ' + item.mode);
    child(card, 'strong', item.status);
    child(card, 'div', '目标 · ' + item.target, 'episode-target');
    if (item.actual) child(card, 'div', '实订 · ' + describe(item.actual));
    child(card, 'div', item.reason);
    child(card, 'div', '记录于 ' + item.recordedAt, 'hint');
    child(card, 'div', item.evidence + ' · ' + item.verifiedAt, 'hint');
    const actions = child(card, 'div', '', 'episode-actions');
    const forget = child(actions, 'button', '忘掉这条', 'small ghost');
    forget.onclick = () => change(data, 'forget',
      '忘掉 ' + item.date + ' 的' + item.mode + '经历？\n' + (item.actual ? describe(item.actual) : item.target) +
      '\n只删除摘要，不改变原任务、订单或重复建单保护。', item.id);
    if (item.reusable === true && !item.pending && item.actual) {
      const use = child(actions, 'button', '参考实订场次', 'small');
      use.onclick = () => choose(data, item);
    }
  }

  function render(data) {
    discard();
    current = data;
    const { items, enabled, version } = data;
    if (!Array.isArray(items) || !version || typeof enabled !== 'boolean') throw new Error();
    history.hidden = false;
    status.textContent = data.message || (enabled ? '记录已开启。' : '记录已关闭。');
    toggle.disabled = false;
    toggle.textContent = enabled ? '关闭记录' : '开启记录';
    toggle.className = enabled ? 'ghost' : 'primary';
    toggle.onclick = () => enabled
      ? change(data, 'disable', '关闭本馆经历记录？停止新增，保留已有记录，查单时仍会更新。')
      : change(data, 'enable', '为当前订场账号开启本馆经历记录？只保存开启后的新经历，不导入旧订单。');
    clear.disabled = !items.length;
    clear.onclick = () => {
      if (items.length) return change(data, 'clear', '清空当前账号在本馆的全部经历？只删除摘要，不改变原任务、订单或重复建单保护。');
    };
    $('episode-empty').hidden = !!items.length;
    if (items.some(item => item.pending))
      $('episode-warning').textContent = '有结果待核对。请先核对原订单和扣款记录，勿重复建单、付款或申请退款。';
    const rank = item => item.id === data.selected ? 0 : item.pending ? 1 : 2;
    for (const item of [...items].sort((a, b) => rank(a) - rank(b))) row(data, item);
  }

  function open(data) {
    if (dialog.open) return;
    $('episode-scope').textContent = '当前订场账号 · ' + (state.header?.stadium?.name || '当前场馆') + ' · 羽毛球';
    dialog.showModal();
    if (data) render(data);
    else return request({ action: 'view' });
  }

  $('episode-back').onclick = () => {
    if (busy || !current) return;
    leaveReview();
    status.textContent = current.message || (current.enabled ? '记录已开启。' : '记录已关闭。');
  };
  reload.onclick = () => request({ action: 'view' });
  $('episode-close').onclick = reset;
  dialog.oncancel = event => { event.preventDefault(); reset(); };
  globalThis.episodePanel = { open, reset };
})();
