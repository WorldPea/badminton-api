const state = {
  dates: [],
  date: null,
  config: null,
  countdown: null,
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
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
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
  $('watch').textContent = (watch || []).join('\n') || '还没有探测记录';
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
        td.textContent = cell.label;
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
    ? `${data.date}｜${s.bookable}/${s.cells} 格可订`
    : `${data.date}｜还没开售`;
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
        <div>${money(order.price)}｜${order.status}｜子订单 ${order.subOrders.length} 张</div>
        <div>请在 <b id="deadline">${data.cancelAtText}</b> 前到小程序支付（<span id="left"></span>）</div>
      </div>
      <div style="margin-top:10px"><button class="small danger" id="cancel-order">取消这张单</button></div>`;
    startCountdown(data.cancelAt);
    $('cancel-order').onclick = () => cancelOrder(order.orderId);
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

async function cancelOrder(orderId) {
  if (!confirm(`取消订单 ${orderId}？已支付的话会走原路退款。`)) return;
  try {
    const data = await api('/api/cancel', { method: 'POST', body: JSON.stringify({ orderId }) });
    toast(data.message);
    loadOrders();
  } catch (error) {
    toast(error.message);
  }
}

async function queryOrder(orderId) {
  try {
    const data = await api(`/api/order?id=${encodeURIComponent(orderId)}`);
    const o = data.order;
    toast(`${o.orderId.slice(-6)}：${o.status}｜付 ${money(o.payment)}｜退 ${money(o.refund)} (${o.refundStatus})`);
  } catch (error) {
    toast(error.message);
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
            <div class="task-meta">开售 ${task.releaseText}｜${task.confirm ? '到点自动建单' : '只探路'}｜上限 ¥${(task.maxPrice / 100).toFixed(0)}</div>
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
    btn.onclick = () => queryOrder(btn.dataset.order);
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
    maxPrice: Number($('task-max').value),
  };
  if (!payload.date) return toast('先选目标日期');
  try {
    const data = await api('/api/task', { method: 'POST', body: JSON.stringify(payload) });
    toast(data.task.confirm ? '任务已挂上，到点自动建单' : '任务已挂上，只探路');
    await loadTasks();
  } catch (error) {
    toast(error.message);
  }
}

async function loadOrders() {
  const data = await api('/api/orders');
  const box = $('orders');
  if (!data.length) {
    box.textContent = '还没有通过脚本下过的单';
    return;
  }
  box.innerHTML = data
    .map(
      (o) => `<div class="order-row">
        <span>${o.date} ${(o.window || []).join('-')} ${(o.courts || []).join('/')}</span>
        <span class="dim">${money(o.price)}｜建单时 ${o.status}｜<code>${o.orderId}</code>
          <button class="small" data-id="${o.orderId}">查状态</button></span>
      </div>`,
    )
    .join('');
  box.querySelectorAll('button[data-id]').forEach((btn) => {
    btn.onclick = () => queryOrder(btn.dataset.id);
  });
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

    const plan = header.config.plan;
    if (!$('courts').value) $('courts').value = plan.courts.join(',');
    if (!$('mobile').value) $('mobile').value = header.config.contactMobile || '';
    if (plan.windows[0]) {
      $('from').value = plan.windows[0][0];
      $('to').value = plan.windows[0][1];
    }
    $('needed').value = plan.courtsNeeded;

    const plan2 = header.config.plan;
    if (!$('task-date').value) {
      $('task-date').value = state.dates[state.dates.length - 1]?.date || header.today;
    }
    if (!$('task-courts').value) $('task-courts').value = plan2.courts.join(',');
    if (!$('task-mobile').value) $('task-mobile').value = header.config.contactMobile || '';
    $('task-needed').value = plan2.courtsNeeded;
    $('task-days').value = header.config.release.daysBefore;
    $('task-at').value = header.config.release.time.slice(0, 5);
    $('task-max').value = (header.config.maxPrice / 100).toFixed(0);

    renderHeader();
    renderDates();
    await loadMatrix();
    await loadOrders();
    await loadTasks();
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
$('preview').onclick = onPreview;
$('book').onclick = onBook;
$('task-add').onclick = addTask;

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
