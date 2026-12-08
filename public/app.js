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
    const age = credentials.ageMinutes ?? 0;
    badge.textContent = `登录态 ${age < 120 ? `${age} 分钟前` : `${Math.floor(age / 60)} 小时前`}`;
    badge.className = age > 60 * 12 ? 'badge warn' : 'badge ok';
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

    renderHeader();
    renderDates();
    await loadMatrix();
    await loadOrders();
  } catch (error) {
    $('stadium').textContent = '加载失败';
    $('stadium-meta').textContent = error.message;
    toast(error.message);
  }
}

$('refresh').onclick = refreshAll;
$('preview').onclick = onPreview;
$('book').onclick = onBook;

refreshAll();
setInterval(() => {
  api('/api/state')
    .then((header) => {
      state.header = header;
      renderHeader();
    })
    .catch(() => {});
}, 60_000);
