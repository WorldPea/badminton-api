const state = {
  dates: [],
  date: null,
  config: null,
  countdown: null,
  initialized: false,
  orderLive: new Map(),
  ordersSeq: 0,
};

const $ = (id) => document.getElementById(id);

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove('show'), 2600);
}

async function api(path, options) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

function money(cents) {
  if (cents === null || cents === undefined) return '—';
  return `¥${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;
}

function weekday(dateStr) {
  return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][
    new Date(`${dateStr}T00:00:00+08:00`).getDay()
  ];
}

function renderHeader() {
  const { stadium, credentials, today, watch } = state.header;
  $('stadium').textContent = stadium.name;
  $('stadium-meta').textContent = `${stadium.address}｜营业 ${stadium.workdayTime}`;
  $('today-badge').textContent = `今天 ${today}`;

  const badge = $('token-badge');
  if (!credentials) {
    badge.textContent = '无登录态';
    badge.className = 'badge warn';
  } else {
    const age = credentials.ageMinutes;
    if (age === null || age === undefined) {
      badge.textContent = '登录态';
      badge.className = 'badge';
    } else if (age >= 90) {
      badge.textContent = `登录态已用 ${age} 分钟 · 建议重抓`;
      badge.className = 'badge warn';
    } else {
      badge.textContent = `登录态已用 ${age} 分钟`;
      badge.className = 'badge ok';
    }
  }
  const watchEl = $('watch');
  const lines = watch || [];
  if (!lines.length) {
    watchEl.textContent = '还没有探测记录';
  } else {
    watchEl.textContent = '';
    lines.forEach((line, idx) => {
      if (idx > 0) watchEl.appendChild(document.createTextNode('\n'));
      const span = document.createElement('span');
      if (!/\bOK\b/.test(line) && /ERR|FAIL|EXPIRED|失效|失败/i.test(line)) {
        span.className = 'watch-err';
      }
      span.textContent = line;
      watchEl.appendChild(span);
    });
  }
}

function renderDates() {
  const box = $('dates');
  box.innerHTML = '';
  for (const day of state.dates) {
    const btn = document.createElement('button');
    btn.className = 'date-btn' + (day.date === state.date ? ' active' : '');
    const status = day.canReserve ? `${day.usableNum} 格可订` : '未开售';
    btn.innerHTML = `<div class="d">${day.date.slice(5)} ${weekday(day.date)}</div>
      <div class="m">${status}${day.minPrice ? ` · ${money(day.minPrice)}起` : ''}</div>`;
    btn.onclick = () => {
      state.date = day.date;
      renderDates();
      loadMatrix();
    };
    box.appendChild(btn);
  }
}

async function loadMatrix() {
  if (!state.date) return;
  $('matrix-hint').textContent = '加载中…';
  try {
    const data = await api(`/api/matrix?date=${state.date}`);
    renderMatrix(data);
  } catch (error) {
    $('matrix-hint').textContent = error.message;
    $('matrix').innerHTML = '';
  }
}

function renderMatrix(data) {
  const table = $('matrix');
  table.innerHTML = '';
  const head = document.createElement('tr');
  head.innerHTML = '<th class="court">场地</th>' + data.columns.map((c) => `<th>${c}</th>`).join('');
  table.appendChild(head);

  for (const row of data.rows) {
    const tr = document.createElement('tr');
    const name = document.createElement('td');
    name.className = 'court';
    name.textContent = row.court;
    tr.appendChild(name);
    for (const cell of row.cells) {
      const td = document.createElement('td');
      if (cell) td.title = `${row.court} ${cell.startTime}-${cell.endTime}`;
      if (!cell) {
        td.className = 'cell empty';
        td.textContent = '·';
      } else if (cell.bookable) {
        td.className = 'cell ok';
        td.dataset.tier = cell.price <= 6000 ? 1 : cell.price <= 9000 ? 2 : cell.price <= 13000 ? 3 : 4;
        td.title = `${row.court} ${cell.startTime}-${cell.endTime} · 点击填入抢场`;
        td.textContent = cell.label;
        td.onclick = () => pickCellIntoForm(row.court, cell);
      } else if (cell.onSale) {
        td.className = 'cell taken';
        td.textContent = cell.label;
      } else {
        td.className = 'cell off';
        td.textContent = '';
      }
      tr.appendChild(td);
    }
    table.appendChild(tr);
  }

  const s = data.summary;
  $('matrix-hint').textContent = s.onSale
    ? `${data.date}｜${s.bookable}/${s.cells} 格可订 · 点击可订格快速填入抢场`
    : `${data.date}｜还没开售`;
}

/** 点击矩阵可订格，快速把该时段与场地置顶填入右侧「抢场」表单 */
function pickCellIntoForm(court, cell) {
  const fromEl = $('from');
  const toEl = $('to');
  if ([...fromEl.options].some((o) => o.value === cell.startTime)) fromEl.value = cell.startTime;
  if ([...toEl.options].some((o) => o.value === cell.endTime)) toEl.value = cell.endTime;
  const existing = $('courts').value.split(',').map((c) => c.trim()).filter(Boolean);
  $('courts').value = [court, ...existing.filter((c) => c !== court)].join(',');
  toast(`已填入抢场：${court} ${cell.startTime}-${cell.endTime}`);
}

function formPayload() {
  return {
    date: state.date,
    window: [$('from').value, $('to').value],
    courts: $('courts').value.split(',').map((c) => c.trim()).filter(Boolean),
    courtsNeeded: Number($('needed').value),
    mobile: $('mobile').value.trim(),
  };
}

function renderSelection(selection) {
  const rows = selection.cells
    .map((c) => `<tr><td>${c.court}</td><td>${c.startTime}-${c.endTime}</td><td>${money(c.price)}</td></tr>`)
    .join('');
  return `<div>${selection.window.join('-')}｜${selection.hours} 小时</div>
    <table><thead><tr><th>场地</th><th>时段</th><th>价格</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="total">合计 ${money(selection.totalPrice)}</div>`;
}

async function onPreview() {
  const box = $('result');
  box.className = 'result';
  box.textContent = '试算中…';
  try {
    const data = await api('/api/preview', { method: 'POST', body: JSON.stringify(formPayload()) });
    box.innerHTML = renderSelection(data.selection);
  } catch (error) {
    box.className = 'result err';
    box.textContent = error.message;
  }
}

async function onBook() {
  const payload = formPayload();
  if (!/^1[3-9]\d{9}$/.test(payload.mobile)) return toast('手机号看起来不对');
  if (!confirm(`按 ${payload.window.join('-')} 建单？\n建好是未支付状态，15 分钟内不付会自动取消。`)) return;

  const box = $('result');
  box.className = 'result';
  box.textContent = '下单中…';
  try {
    const data = await api('/api/book', { method: 'POST', body: JSON.stringify(payload) });
    const order = data.order;
    box.className = 'result ok';
    box.innerHTML = `<div class="order-card">
        <div>建单成功：<code>${order.orderId}</code></div>
        <div>${money(order.price)}｜${orderStatus(order.status).text}｜子订单 ${order.subOrders.length} 张</div>
        <div>请在 <b id="deadline">${data.cancelAtText}</b> 前到小程序支付（<span id="left"></span>）</div>
      </div>
      <div style="margin-top:10px"><button class="small danger" id="cancel-order">取消这张单</button></div>`;
    startCountdown(data.cancelAt);
    $('cancel-order').onclick = () => refundOrder(order.orderId);
    loadOrders();
  } catch (error) {
    box.className = 'result err';
    box.textContent = error.message;
  }
}

function startCountdown(epoch) {
  clearInterval(state.countdown);
  const tick = () => {
    const left = $('left');
    if (!left) return clearInterval(state.countdown);
    const sec = Math.max(0, Math.round((epoch - Date.now()) / 1000));
    left.textContent = sec > 0 ? `剩 ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}` : '已超时，订单会被自动取消';
  };
  tick();
  state.countdown = setInterval(tick, 1000);
}

/** 已见过的订单状态；没见过的原样显示代码，不去猜 */
const ORDER_STATUS = {
  UNPAID: { text: '待支付', tone: 'warn' },
  PAID: { text: '已支付', tone: 'ok' },
  CLOSED: { text: '已关闭', tone: 'muted' },
};
const REFUND_STATUS = { PROCESSING: '退款中', FULLY: '全额' };
const ORDER_VIA = { web: '网页', scheduler: '定时任务', cli: '命令行' };

function orderStatus(code) {
  return ORDER_STATUS[code] ?? { text: code || '未知', tone: 'muted' };
}

/** 实时状态：已支付但已全额退款的，按「已退款」显示 */
function liveStatus(o) {
  if (o.status === 'PAID' && o.refundStatus === 'FULLY') return { text: '已退款', tone: 'muted' };
  return orderStatus(o.status);
}

/** 终态订单：关闭或全额退完后状态不会再变化，页面内可缓存避免重复打接口 */
function isTerminalOrder(o) {
  return o.status === 'CLOSED' || (o.status === 'PAID' && o.refundStatus === 'FULLY');
}

/** 按实时状态决定操作按钮文案与可用态 */
function actionForOrder(o) {
  if (!o) return { text: '退款', danger: true, disabled: false, title: '查询实时状态并处理退款或取消' };
  if (o.status === 'UNPAID') {
    return { text: '取消', danger: true, disabled: false, title: '取消未支付订单并释放场次' };
  }
  if (o.status === 'PAID' && o.refundStatus !== 'FULLY') {
    return { text: '退款', danger: true, disabled: false, title: '查看可退金额并申请原路退款' };
  }
  if (isTerminalOrder(o)) {
    return {
      text: '退款',
      danger: false,
      disabled: true,
      title: o.status === 'CLOSED' ? '订单已关闭' : '已全额退款',
    };
  }
  return { text: '退款', danger: true, disabled: false, title: '查询实时状态并尝试退款' };
}

/** 本地时间 12-08 15:01 */
function shortTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 查单结果里值得一说的：实付、退款、支付截止 */
function orderDetail(o) {
  const parts = [];
  if (o.payment) parts.push(`实付 ${money(o.payment)}`);
  if (o.refund || (o.refundStatus && o.refundStatus !== 'NONE')) {
    const refundText = REFUND_STATUS[o.refundStatus] ?? o.refundStatus;
    parts.push(`退款 ${money(o.refund)}${refundText ? `（${refundText}）` : ''}`);
  }
  if (o.status === 'UNPAID' && o.orderCancelTime > Date.now()) {
    parts.push(`${shortTime(o.orderCancelTime).slice(6)} 前支付`);
  }
  return parts;
}

async function fetchOrderLive(orderId) {
  const data = await api(`/api/order?id=${encodeURIComponent(orderId)}`);
  return data.order;
}

async function queryOrder(orderId) {
  try {
    return await fetchOrderLive(orderId);
  } catch (error) {
    toast(error.message);
    return null;
  }
}

const TASK_STATUS = {
  waiting: '等待开抢',
  running: '抢场中',
  success: '成功',
  failed: '失败',
  cancelled: '已取消',
};

function countdownText(task) {
  const now = Date.now();
  if (task.status === 'waiting') {
    const left = Math.max(0, task.releaseAt - now);
    const h = Math.floor(left / 3600000);
    const m = Math.floor((left % 3600000) / 60000);
    const sec = Math.floor((left % 60000) / 1000);
    return h > 0 ? `还有 ${h} 小时 ${m} 分` : m > 0 ? `还有 ${m} 分 ${sec} 秒` : `还有 ${sec} 秒`;
  }
  if (task.status === 'running') {
    const spent = Math.max(0, Math.round((now - (task.startedAt || now)) / 1000));
    return `已开抢 ${spent} 秒`;
  }
  return task.message || '';
}

function renderTasks(data) {
  state.tasks = data.tasks;
  const box = $('tasks');
  if (!data.tasks.length) {
    box.innerHTML = '<div class="hint">还没有任务。填好日期和窗口，勾「到点自动建单」再挂。</div>';
    return;
  }
  box.innerHTML = data.tasks
    .map((task) => {
      const window = (task.plan.windows[0] || []).join('-');
      const courtsText = task.plan.courts.slice(0, task.plan.courtsNeeded).join('/');
      const logs = task.logs.slice(-4).map((l) => `${new Date(l.at).toTimeString().slice(0, 8)} ${l.text}`).join('\n');
      const actions = [];
      if (task.status === 'waiting' || task.status === 'running') {
        actions.push(`<button class="small" data-cancel="${task.id}">取消</button>`);
      }
      if (task.orderId) {
        actions.push(`<button class="small" data-order="${task.orderId}">查订单</button>`);
      }
      if (task.status !== 'waiting' && task.status !== 'running') {
        actions.push(`<button class="small" data-remove="${task.id}">移除</button>`);
      }
      return `<div class="task">
        <div class="task-head">
          <div>
            <span class="task-title">${task.date} ${window} · ${courtsText} · ${task.plan.courtsNeeded} 块</span>
            <div class="task-meta">开售 ${task.releaseText}｜${task.confirm ? '到点自动建单' : '只探路'}${task.fast ? '｜极速模式' : ''}｜上限 ¥${(task.maxPrice / 100).toFixed(0)}</div>
          </div>
          <span class="task-status ${task.status}">${TASK_STATUS[task.status]}</span>
        </div>
        <div class="task-meta" data-countdown="${task.id}">${countdownText(task)}</div>
        <pre class="task-logs">${logs || '（暂无日志）'}</pre>
        <div class="task-actions">${actions.join('')}</div>
      </div>`;
    })
    .join('');

  box.querySelectorAll('[data-cancel]').forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm('取消这个抢场任务？')) return;
      await api('/api/task/cancel', { method: 'POST', body: JSON.stringify({ id: btn.dataset.cancel }) });
      loadTasks();
    };
  });
  box.querySelectorAll('[data-remove]').forEach((btn) => {
    btn.onclick = async () => {
      await api('/api/task/remove', { method: 'POST', body: JSON.stringify({ id: btn.dataset.remove }) });
      loadTasks();
    };
  });
  box.querySelectorAll('[data-order]').forEach((btn) => {
    btn.onclick = async () => {
      const o = await queryOrder(btn.dataset.order);
      if (o) toast(`${o.orderId.slice(-6)}：${[liveStatus(o).text, ...orderDetail(o)].join('｜')}`);
    };
  });
}

function tickTasks() {
  for (const task of state.tasks || []) {
    const el = document.querySelector(`[data-countdown="${task.id}"]`);
    if (el) el.textContent = countdownText(task);
  }
}

async function loadTasks() {
  try {
    renderTasks(await api('/api/tasks'));
  } catch (error) {
    toast(error.message);
  }
}

async function addTask() {
  const payload = {
    date: $('task-date').value,
    window: [$('task-from').value, $('task-to').value],
    courts: $('task-courts').value.split(',').map((c) => c.trim()).filter(Boolean),
    courtsNeeded: Number($('task-needed').value),
    mobile: $('task-mobile').value.trim(),
    daysBefore: Number($('task-days').value),
    at: `${$('task-at').value}:00`,
    confirm: $('task-confirm').checked,
    fast: $('task-fast').checked,
    maxPrice: Number($('task-max').value),
  };
  if (!payload.date) return toast('先选目标日期');
  try {
    const data = await api('/api/task', { method: 'POST', body: JSON.stringify(payload) });
    toast(
      data.task.confirm
        ? data.task.fast
          ? '任务已挂上，到点极速建单'
          : '任务已挂上，到点自动建单'
        : '任务已挂上，只探路',
    );
    await loadTasks();
  } catch (error) {
    toast(error.message);
  }
}

/** 把实时查到的状态写回订单行，并同步该行操作按钮状态 */
function showLiveStatus(o, fetchedAt = Date.now()) {
  state.orderLive.set(o.orderId, { order: o, fetchedAt });
  const el = document.querySelector(`[data-status="${o.orderId}"]`);
  if (el) {
    const st = liveStatus(o);
    const items = [...orderDetail(o), `${shortTime(fetchedAt).slice(6)} 同步`];
    el.innerHTML = `<span class="chip ${st.tone}">${st.text}</span><span class="o-detail">${items
      .map((t) => `<span class="o-detail-item">${t}</span>`)
      .join('')}</span>`;
  }
  const refundBtn = document.querySelector(`button[data-refund="${o.orderId}"]`);
  if (refundBtn) {
    const act = actionForOrder(o);
    refundBtn.textContent = act.text;
    refundBtn.disabled = act.disabled;
    refundBtn.title = act.title;
    refundBtn.className = act.danger ? 'small danger' : 'small';
  }
}

/** 同步失败时回退到建单时刻状态（虚线框），避免误导为当前状态 */
function showFallbackStatus(o, reason) {
  const el = document.querySelector(`[data-status="${o.orderId}"]`);
  if (!el) return;
  const note = reason ? `<span class="o-detail"><span class="o-detail-item">${reason}</span></span>` : '';
  el.innerHTML = `<span class="chip stale">建单时：${orderStatus(o.status).text}</span>${note}`;
}

/** 退款：先查实时状态和可退金额，确认后才提交；未支付的单改为取消 */
async function refundOrder(orderId) {
  let preview;
  try {
    preview = await api(`/api/refund/preview?id=${encodeURIComponent(orderId)}`);
  } catch (error) {
    return toast(error.message);
  }
  const { order, items } = preview;
  showLiveStatus(order);

  let question;
  if (order.status === 'UNPAID') {
    question = `这张单还没支付，不用退款。\n要取消它并释放场次吗？\n\n订单 ${orderId}`;
  } else if (order.status === 'PAID') {
    const refundable = items.filter((i) => i.refundStatus === 'NONE');
    if (!refundable.length) return toast('没有可退的子订单（可能已在退款中或已退完）');
    const total = refundable.reduce((sum, i) => sum + i.refundMoney, 0);
    const lines = refundable.map(
      (i) => `  ${i.courtName ?? ''} ${i.startLocalDate ?? ''} ${i.startTime ?? ''}-${i.endTime ?? ''}  可退 ${money(i.refundMoney)}`,
    );
    question = `申请退款 ${money(total)}，原路退回（实付 ${money(order.payment)}）：\n${lines.join('\n')}\n\n订单 ${orderId}\n提交后不能撤回。`;
  } else {
    return toast(`订单${orderStatus(order.status).text}，不能退款`);
  }
  if (!confirm(question)) return;

  try {
    const data = await api('/api/cancel', { method: 'POST', body: JSON.stringify({ orderId }) });
    toast(data.message);
  } catch (error) {
    return toast(error.message);
  }
  const fresh = await queryOrder(orderId);
  if (fresh) showLiveStatus(fresh);
}

async function loadOrders({ forceLive = false } = {}) {
  const seq = ++state.ordersSeq;
  const data = await api('/api/orders');
  if (seq !== state.ordersSeq) return;
  const box = $('orders');
  const hint = $('orders-hint');
  if (!data.length) {
    box.textContent = '还没有通过脚本下过的单';
    if (hint) hint.textContent = 'data/orders.jsonl';
    return;
  }
  box.innerHTML = data
    .map((o) => {
      const via = ORDER_VIA[o.via];
      const slotText = `${o.date.slice(5)} ${weekday(o.date)} ${(o.window || []).join('-')} · ${(o.courts || []).join('/')}`;
      return `<div class="order-row">
        <span class="o-slot"><span class="o-slot-main" title="${slotText}">${slotText}</span><code title="${o.orderId}">${o.orderId}</code></span>
        <span class="o-created">${o.at ? `建单 ${shortTime(Date.parse(o.at))}` : ''}${via ? ` · ${via}` : ''}</span>
        <span class="o-price">${money(o.price)}</span>
        <span class="o-status" data-status="${o.orderId}"><span class="chip loading">同步中…</span></span>
        <span class="o-actions"><button class="small" data-id="${o.orderId}">刷新</button><button class="small danger" data-refund="${o.orderId}">退款</button></span>
      </div>`;
    })
    .join('');

  box.querySelectorAll('button[data-id]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      const o = await queryOrder(btn.dataset.id);
      btn.disabled = false;
      if (o) showLiveStatus(o);
    };
  });
  box.querySelectorAll('button[data-refund]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await refundOrder(btn.dataset.refund);
      } finally {
        const cached = state.orderLive.get(btn.dataset.refund);
        if (cached) {
          btn.disabled = actionForOrder(cached.order).disabled;
        } else {
          btn.disabled = false;
        }
      }
    };
  });

  // 终态缓存直接回填，其余订单并发拉取实时状态直接展示在列表中
  const pending = [];
  for (const o of data) {
    const cached = !forceLive ? state.orderLive.get(o.orderId) : null;
    if (cached && isTerminalOrder(cached.order)) {
      showLiveStatus(cached.order, cached.fetchedAt);
    } else {
      pending.push(o);
    }
  }

  if (!pending.length) {
    if (hint) hint.textContent = `共 ${data.length} 笔 · 已同步实时状态`;
    return;
  }

  let done = 0;
  let failed = 0;
  let authFailed = false;
  if (hint) hint.textContent = `同步实时状态 0/${pending.length}…`;

  let cursor = 0;
  const workers = Array.from({ length: Math.min(4, pending.length) }, async () => {
    while (cursor < pending.length) {
      if (seq !== state.ordersSeq) return;
      const item = pending[cursor++];
      if (authFailed) {
        showFallbackStatus(item, '');
        continue;
      }
      try {
        const live = await fetchOrderLive(item.orderId);
        if (seq !== state.ordersSeq) return;
        showLiveStatus(live);
      } catch (error) {
        if (seq !== state.ordersSeq) return;
        failed++;
        if (error.status === 401) {
          authFailed = true;
          showFallbackStatus(item, '');
        } else {
          showFallbackStatus(item, '查询失败');
        }
      }
      done++;
      if (hint && seq === state.ordersSeq) {
        hint.textContent = authFailed
          ? '登录态已失效，暂显示建单时状态'
          : `同步实时状态 ${done}/${pending.length}…`;
      }
    }
  });

  await Promise.all(workers);
  if (seq !== state.ordersSeq || !hint) return;
  if (authFailed) {
    hint.textContent = '登录态已失效，暂显示建单时状态';
  } else if (failed) {
    hint.textContent = `共 ${data.length} 笔 · ${failed} 笔同步失败`;
  } else {
    hint.textContent = `共 ${data.length} 笔 · 已同步实时状态`;
  }
}

/** 预览「定时抢场」实际对应的开售时刻，避免算错提前天数 */
function updateTaskReleasePreview() {
  const el = $('task-release-preview');
  if (!el) return;
  const dateStr = $('task-date').value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    el.textContent = '';
    return;
  }
  const days = Math.max(0, Number($('task-days').value) || 0);
  const at = $('task-at').value || '07:00';
  const target = new Date(`${dateStr}T00:00:00+08:00`);
  const release = new Date(target.getTime() - days * 86_400_000);
  const p = (n) => String(n).padStart(2, '0');
  const releaseDate = `${release.getFullYear()}-${p(release.getMonth() + 1)}-${p(release.getDate())}`;
  const releaseMs = Date.parse(`${releaseDate}T${at}:00+08:00`);
  const prefix = `目标 ${dateStr.slice(5)} ${weekday(dateStr)}`;
  if (Number.isFinite(releaseMs) && releaseMs <= Date.now()) {
    el.textContent = `${prefix} · 开售时间 ${releaseDate.slice(5)} ${weekday(releaseDate)} ${at}（已开售，挂上即开抢）`;
  } else {
    el.textContent = `${prefix} · 将在 ${releaseDate.slice(5)} ${weekday(releaseDate)} ${at} 开售`;
  }
}

async function refreshAll() {
  try {
    const header = await api('/api/state');
    state.header = header;
    state.config = header.config;
    state.dates = header.days;

    const canReserve = state.dates.filter((d) => d.canReserve);
    if (!state.date || !state.dates.some((d) => d.date === state.date)) {
      state.date = (canReserve[canReserve.length - 1] || state.dates[0]).date;
    }

    if (!state.initialized) {
      const plan = header.config.plan;
      if (!$('courts').value) $('courts').value = plan.courts.join(',');
      if (!$('mobile').value) $('mobile').value = header.config.contactMobile || '';
      if (plan.windows[0]) {
        $('from').value = plan.windows[0][0];
        $('to').value = plan.windows[0][1];
      }
      $('needed').value = plan.courtsNeeded;

      if (!$('task-date').value) {
        $('task-date').value = state.dates[state.dates.length - 1]?.date || header.today;
      }
      if (!$('task-courts').value) $('task-courts').value = plan.courts.join(',');
      if (!$('task-mobile').value) $('task-mobile').value = header.config.contactMobile || '';
      $('task-needed').value = plan.courtsNeeded;
      $('task-days').value = header.config.release.daysBefore;
      $('task-at').value = header.config.release.time.slice(0, 5);
      $('task-max').value = (header.config.maxPrice / 100).toFixed(0);
      state.initialized = true;
    }
    updateTaskReleasePreview();

    renderHeader();
    renderDates();
    await Promise.all([loadMatrix(), loadOrders(), loadTasks()]);
  } catch (error) {
    $('stadium').textContent = '加载失败';
    $('stadium-meta').textContent = error.message;
    toast(error.message);
  }
}

/** 时间窗口只给整点：开始 08:00–22:00，结束 09:00–23:00（场馆营业 08:00–23:00） */
function fillHours(id, first, last, value) {
  const options = [];
  for (let h = first; h <= last; h++) options.push(`<option>${String(h).padStart(2, '0')}:00</option>`);
  $(id).innerHTML = options.join('');
  $(id).value = value;
}
fillHours('from', 8, 22, '10:00');
fillHours('to', 9, 23, '12:00');
fillHours('task-from', 8, 22, '10:00');
fillHours('task-to', 9, 23, '12:00');

$('refresh').onclick = refreshAll;
$('orders-refresh').onclick = () => loadOrders({ forceLive: true });
$('preview').onclick = onPreview;
$('book').onclick = onBook;
$('task-add').onclick = addTask;
for (const id of ['task-date', 'task-days', 'task-at']) {
  $(id).addEventListener('input', updateTaskReleasePreview);
  $(id).addEventListener('change', updateTaskReleasePreview);
}

refreshAll();
setInterval(tickTasks, 1000);
setInterval(() => {
  if (document.hidden) return;
  loadTasks().catch(() => {});
}, 15_000);

setInterval(() => {
  api('/api/state')
    .then((header) => {
      state.header = header;
      renderHeader();
    })
    .catch(() => {});
}, 60_000);
