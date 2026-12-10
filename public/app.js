const state = {
  dates: [],
  date: null,
  config: null,
  countdown: null,
  initialized: false,
  mode: 'now',
  courtsNeeded: 2,
  selectedCourts: [],
  availableCourts: [],
  courtPopoverOpen: false,
  dragCourt: null,
  taskDateManual: false,
  watchUntilManual: false,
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

function renderBookDate() {
  const el = $('book-date-display');
  if (!el) return;
  el.textContent = state.date ? `${state.date.slice(5)} ${weekday(state.date)} · 跟随矩阵` : '跟随左侧矩阵';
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
  renderBookDate();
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
  // 表头只给开始时刻；合并格（如 20:00-22:00）要写出结束时刻，否则看着像 1 小时
  const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const headLabel = (start, i) => {
    const end = data.rows.map((r) => r.cells[i]?.endTime).find(Boolean);
    return end && minutes(end) - minutes(start) > 60 ? `${start}–${end}` : start;
  };
  head.innerHTML = '<th class="court">场地</th>' + data.columns.map((c, i) => `<th>${headLabel(c, i)}</th>`).join('');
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
        td.title = `${row.court} ${cell.startTime}-${cell.endTime}${cell.cardPrice != null ? ` · 储值卡 ${money(cell.cardPrice)}` : ''} · 点击填入抢场`;
        if (cell.cardPrice != null) {
          const main = document.createElement('span');
          main.className = 'price-main';
          main.textContent = cell.label;
          const card = document.createElement('span');
          card.className = 'card-price';
          card.textContent = String(+(cell.cardPrice / 100).toFixed(2));
          td.append(main, card);
        } else {
          td.textContent = cell.label;
        }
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

  const courts = data.rows.map((r) => r.court);
  if (courts.length) {
    state.availableCourts = courts;
    renderCourtPicker();
  }
}

/** 切换订场模式：立即抢场 / 定时抢场 / 捡漏 */
function setBookMode(mode) {
  state.mode = mode === 'schedule' || mode === 'watch' ? mode : 'now';
  $('book-panel').dataset.mode = state.mode;
  document.querySelectorAll('[data-mode-set]').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.modeSet === state.mode));
  });
  setCourtPopover(false);
  if (state.mode === 'watch') {
    syncWatchUntil();
    updateWatchPreview();
  }
  if (state.tasks) renderTasks({ tasks: state.tasks });
}

/** 分段按钮：每个窗口要几块场 */
function setCourtsNeeded(n) {
  const val = Math.min(4, Math.max(1, Number(n) || 2));
  state.courtsNeeded = val;
  document.querySelectorAll('#needed-seg [data-needed]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(Number(btn.dataset.needed) === val));
  });
}

/** 窗口时间防倒挂：开始 >= 结束时自动顺延/回退 2 小时 */
function syncWindowBounds(changed) {
  const fromEl = $('from');
  const toEl = $('to');
  const fromH = Number(fromEl.value.slice(0, 2));
  const toH = Number(toEl.value.slice(0, 2));
  if (toH > fromH) return;
  if (changed === 'from') {
    toEl.value = `${String(Math.min(23, fromH + 2)).padStart(2, '0')}:00`;
  } else {
    fromEl.value = `${String(Math.max(8, toH - 2)).padStart(2, '0')}:00`;
  }
}

function parseCourtKey(name) {
  const m = String(name).match(/^([A-Za-z]+)(\d+)$/);
  return m ? { group: m[1].toUpperCase(), num: Number(m[2]) } : { group: '其他', num: Number.MAX_SAFE_INTEGER };
}

function setCourtPopover(open) {
  state.courtPopoverOpen = Boolean(open);
  $('court-picker').classList.toggle('open', state.courtPopoverOpen);
  $('court-popover').hidden = !state.courtPopoverOpen;
  $('court-trigger').setAttribute('aria-expanded', String(state.courtPopoverOpen));
}

function setSelectedCourts(courts) {
  state.selectedCourts = [...new Set(courts.map((c) => String(c).trim()).filter(Boolean))];
  renderCourtPicker();
}

function toggleCourt(court) {
  if (state.selectedCourts.includes(court)) {
    setSelectedCourts(state.selectedCourts.filter((c) => c !== court));
  } else {
    setSelectedCourts([...state.selectedCourts, court]);
  }
}

function moveCourt(fromCourt, toCourt) {
  if (!fromCourt || !toCourt || fromCourt === toCourt) return;
  const list = [...state.selectedCourts];
  const fromIdx = list.indexOf(fromCourt);
  const toIdx = list.indexOf(toCourt);
  if (fromIdx < 0 || toIdx < 0) return;
  list.splice(fromIdx, 1);
  list.splice(toIdx, 0, fromCourt);
  setSelectedCourts(list);
}

/** 渲染场地优先级有序标签与分组下拉选择面板 */
function renderCourtPicker() {
  const chipsEl = $('court-chips');
  if (!chipsEl) return;

  if (!state.selectedCourts.length) {
    chipsEl.innerHTML = '<span class="c-placeholder">点击按顺位选择场地…</span>';
  } else {
    chipsEl.innerHTML = state.selectedCourts
      .map(
        (c, idx) =>
          `<span class="c-chip" draggable="true" data-court="${c}"><b class="c-rank">${idx + 1}</b>${c}<button type="button" class="c-del" data-del="${c}" aria-label="移除 ${c}">×</button></span>`,
      )
      .join('');
    chipsEl.querySelectorAll('.c-del').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        toggleCourt(btn.dataset.del);
      };
    });
    chipsEl.querySelectorAll('.c-chip').forEach((chip) => {
      chip.ondragstart = (e) => {
        state.dragCourt = chip.dataset.court;
        chip.classList.add('dragging');
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', chip.dataset.court);
      };
      chip.ondragover = (e) => {
        e.preventDefault();
        if (state.dragCourt && state.dragCourt !== chip.dataset.court) {
          chip.classList.add('drag-over');
        }
      };
      chip.ondragleave = () => chip.classList.remove('drag-over');
      chip.ondrop = (e) => {
        e.preventDefault();
        chip.classList.remove('drag-over');
        moveCourt(state.dragCourt, chip.dataset.court);
      };
      chip.ondragend = () => {
        state.dragCourt = null;
        chip.classList.remove('dragging');
      };
    });
  }

  const groupsEl = $('court-groups');
  const pool = [...new Set([...state.availableCourts, ...state.selectedCourts])];
  const byGroup = new Map();
  for (const name of pool) {
    const { group } = parseCourtKey(name);
    if (!byGroup.has(group)) byGroup.set(group, []);
    byGroup.get(group).push(name);
  }
  const groupOrder = [...byGroup.keys()].sort((a, b) => {
    const pref = { A: 1, B: 2, V: 3 };
    return (pref[a] ?? 9) - (pref[b] ?? 9) || a.localeCompare(b);
  });

  if (!groupOrder.length) {
    groupsEl.innerHTML = '<div class="hint">场次矩阵加载后自动列出全部场地</div>';
    return;
  }

  groupsEl.innerHTML = groupOrder
    .map((group) => {
      const items = byGroup
        .get(group)
        .sort((a, b) => parseCourtKey(a).num - parseCourtKey(b).num || a.localeCompare(b));
      const buttons = items
        .map((c) => {
          const rank = state.selectedCourts.indexOf(c) + 1;
          return `<button type="button" class="court-opt${rank ? ' selected' : ''}" data-opt="${c}">${
            rank ? `<b class="c-rank">${rank}</b>` : ''
          }${c}</button>`;
        })
        .join('');
      return `<div><div class="court-group-title">${group === '其他' ? group : `${group} 区`}</div><div class="court-grid">${buttons}</div></div>`;
    })
    .join('');

  groupsEl.querySelectorAll('[data-opt]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      toggleCourt(btn.dataset.opt);
    };
  });
}

/** 点击矩阵可订格，快速把该时段与场地置顶填入右侧「订场」表单 */
function pickCellIntoForm(court, cell) {
  const fromEl = $('from');
  const toEl = $('to');
  if ([...fromEl.options].some((o) => o.value === cell.startTime)) fromEl.value = cell.startTime;
  if ([...toEl.options].some((o) => o.value === cell.endTime)) toEl.value = cell.endTime;
  setSelectedCourts([court, ...state.selectedCourts.filter((c) => c !== court)]);
  toast(`已填入：${court} ${cell.startTime}-${cell.endTime}`);
}

function formPayload() {
  return {
    date: state.date,
    window: [$('from').value, $('to').value],
    courts: [...state.selectedCourts],
    courtsNeeded: state.courtsNeeded,
    mobile: $('mobile').value.trim(),
  };
}

/** 保存当前常用参数为默认配置（写入 data/config.json） */
async function saveDefaults() {
  if (!state.selectedCourts.length) return toast('请至少选 1 块场地');
  const mobile = $('mobile').value.trim();
  if (mobile && !/^1[3-9]\d{9}$/.test(mobile)) return toast('手机号格式不对');
  const mainWin = [$('from').value, $('to').value];
  const restWins = (state.config?.plan?.windows || [])
    .slice(1)
    .filter((w) => w[0] !== mainWin[0] || w[1] !== mainWin[1]);
  try {
    const res = await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        contactMobile: mobile,
        windows: [mainWin, ...restWins],
        courts: [...state.selectedCourts],
        courtsNeeded: state.courtsNeeded,
        daysBefore: Number($('task-days').value),
        time: `${$('task-at').value || '07:00'}:00`,
      }),
    });
    state.config = res.config;
    toast('已保存为默认配置');
  } catch (error) {
    toast(error.message);
  }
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
  const payload = formPayload();
  if (!payload.courts.length) return toast('请至少选 1 块场地');
  const box = $('result');
  box.className = 'result';
  box.textContent = '试算中…';
  try {
    const data = await api('/api/preview', { method: 'POST', body: JSON.stringify(payload) });
    box.innerHTML = renderSelection(data.selection);
  } catch (error) {
    box.className = 'result err';
    box.textContent = error.message;
  }
}

async function onBook() {
  const payload = formPayload();
  if (!payload.courts.length) return toast('请至少选 1 块场地');
  if (!/^1[3-9]\d{9}$/.test(payload.mobile)) return toast('手机号看起来不对');
  if (!confirm(`按 ${payload.date.slice(5)} ${weekday(payload.date)} ${payload.window.join('-')} 建单？\n建好是未支付状态，15 分钟内不付会自动取消。`)) return;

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
        ${data.cardPay?.paid
          ? `<div>${data.paymentNote}</div>`
          : `${data.cardPay ? `<div>储值卡支付失败：${data.cardPay.error}</div>` : ''}<div>请在 <b id="deadline">${data.cancelAtText}</b> 前到小程序支付（<span id="left"></span>）</div>`}
      </div>
      <div style="margin-top:10px"><button class="small danger" id="cancel-order">取消这张单</button></div>`;
    if (!data.cardPay?.paid) startCountdown(data.cancelAt);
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
const ORDER_VIA = { web: '网页', scheduler: '定时任务', watch: '捡漏任务', cli: '命令行' };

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
const WATCH_STATUS = {
  waiting: '等待中',
  running: '捡漏中',
  success: '成功',
  failed: '失败',
  cancelled: '已取消',
};

/** 任务状态文案：捡漏暂停等登录态时要能看出来 */
function taskStatusText(task) {
  if (task.mode === 'watch' && task.status === 'running' && task.loginPaused) return '等待登录态';
  return (task.mode === 'watch' ? WATCH_STATUS : TASK_STATUS)[task.status] || task.status;
}

function leftText(left) {
  const h = Math.floor(left / 3600000);
  const m = Math.floor((left % 3600000) / 60000);
  const sec = Math.floor((left % 60000) / 1000);
  return h > 0 ? `${h} 小时 ${m} 分` : m > 0 ? `${m} 分 ${sec} 秒` : `${sec} 秒`;
}

function countdownText(task) {
  const now = Date.now();
  if (task.mode === 'watch') {
    if (task.status === 'running') {
      if (task.loginPaused) return '登录态失效，等待重新导入（npm run token）';
      const left = Math.max(0, (task.until || 0) - now);
      return `已轮询 ${task.attempts || 0} 次 · 距截止 ${leftText(left)}`;
    }
    if (task.status === 'waiting') return '即将开始';
    return task.message || '';
  }
  if (task.status === 'waiting') {
    const left = Math.max(0, task.releaseAt - now);
    return `还有 ${leftText(left)}`;
  }
  if (task.status === 'running') {
    const spent = Math.max(0, Math.round((now - (task.startedAt || now)) / 1000));
    return `已开抢 ${spent} 秒`;
  }
  return task.message || '';
}

const isActiveTask = (t) => t.status === 'waiting' || t.status === 'running';

/** 当前 Tab 对应的任务：定时抢场看定时任务，捡漏看捡漏任务，立即抢场不展示任务 */
function tasksOfMode(tasks, mode = state.mode) {
  if (mode === 'watch') return tasks.filter((t) => t.mode === 'watch');
  if (mode === 'schedule') return tasks.filter((t) => t.mode !== 'watch');
  return [];
}

function renderTasks(data) {
  state.tasks = data.tasks;
  // Tab 上标出进行中的任务数，切到别的 Tab 也知道还有任务在跑
  document.querySelectorAll('[data-mode-set]').forEach((btn) => {
    const active = tasksOfMode(data.tasks, btn.dataset.modeSet).filter(isActiveTask).length;
    if (active) btn.dataset.count = String(active);
    else delete btn.dataset.count;
  });

  const watchMode = state.mode === 'watch';
  $('tasks-panel').hidden = state.mode === 'now';
  $('tasks-title').textContent = watchMode ? '捡漏任务' : '定时任务';
  const tasks = tasksOfMode(data.tasks);
  const box = $('tasks');
  const clearBtn = $('tasks-clear-done');
  const finished = tasks.filter((t) => !isActiveTask(t));
  if (clearBtn) {
    clearBtn.hidden = finished.length === 0;
    clearBtn.textContent = `清理已结束 (${finished.length})`;
  }
  if (!tasks.length) {
    box.innerHTML = `<div class="hint">还没有${watchMode ? '捡漏' : '定时'}任务，填好上面的参数即可挂上。</div>`;
    return;
  }
  box.innerHTML = tasks
    .map((task) => {
      const watch = task.mode === 'watch';
      const window = task.plan.windows.map((w) => w.join('-')).join(' › ');
      // 完整优先级单独一行，标题只放日期、时段和块数，窄卡片里也不会从中间断开
      const courtsText = task.plan.courts.join(' › ');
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
      const statusKey = watch && task.status === 'running' && task.loginPaused ? 'waiting' : task.status;
      // 每段整体不断行，窄卡片里只在「｜」处换行
      const metaParts = watch
        ? [task.releaseText, task.confirm ? '命中自动建单' : '只探路', `间隔 ${Math.round((task.intervalMs || 10000) / 1000)}s`]
        : [`开售 ${task.releaseText}`, task.confirm ? '到点自动建单' : '只探路', ...(task.fast ? ['极速模式'] : [])];
      metaParts.push(`上限 ¥${(task.maxPrice / 100).toFixed(0)}`);
      // 分隔符由样式加在每段前面，换到新行时行首那个会被裁掉，行尾也不留「｜」
      const meta = metaParts.map((part) => `<span class="nw">${part}</span>`).join('');
      return `<div class="task">
        <div class="task-head">
          <div>
            <span class="task-title">${watch ? '<span class="task-mode">捡漏</span>' : ''}<span class="nw">${task.date.slice(5)} ${weekday(task.date)}</span> <span class="nw">${window} · ${task.plan.courtsNeeded} 块</span></span>
            <div class="task-meta">场地 ${courtsText}</div>
            <div class="task-meta task-parts"><div>${meta}</div></div>
          </div>
          <span class="task-status ${statusKey}">${taskStatusText(task)}</span>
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
    window: [$('from').value, $('to').value],
    courts: [...state.selectedCourts],
    courtsNeeded: state.courtsNeeded,
    mobile: $('mobile').value.trim(),
    daysBefore: Number($('task-days').value),
    at: `${$('task-at').value}:00`,
    confirm: $('task-confirm').checked,
    fast: $('task-fast').checked,
    maxPrice: Number($('task-max').value),
  };
  if (!payload.date) return toast('先选目标日期');
  if (!payload.courts.length) return toast('请至少选 1 块场地');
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

const HOUR_MS = 3600_000;
/** 目标日期 + 窗口开始的毫秒时刻（北京时间） */
const watchStartMs = () => Date.parse(`${$('task-date').value}T${$('from').value}:00+08:00`);
/** 毫秒 → datetime-local 的值（北京时间 YYYY-MM-DDTHH:mm） */
const toLocalInput = (ms) => new Date(ms + 8 * HOUR_MS).toISOString().slice(0, 16);

/**
 * 捡漏截止默认 = 开场前 24.5 小时：全额退款线（开场前 24 小时）前留 30 分钟问人组局；已过就盯到开场。
 * 手动改过就不再自动覆盖。
 */
function syncWatchUntil() {
  if (state.watchUntilManual) return;
  const start = watchStartMs();
  if (!Number.isFinite(start)) return;
  const line = start - 24.5 * HOUR_MS;
  $('watch-until').value = toLocalInput(line > Date.now() ? line : start);
}

/** 预览捡漏任务的截止与轮询间隔，截止已过时提醒 */
function updateWatchPreview() {
  const el = $('watch-preview');
  if (!el) return;
  const dateStr = $('task-date').value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    el.textContent = '';
    el.classList.remove('warn');
    return;
  }
  const until = $('watch-until').value;
  const untilMs = Date.parse(`${until}:00+08:00`);
  const interval = Math.max(3, Number($('watch-interval').value) || 10);
  const prefix = `目标 ${dateStr.slice(5)} ${weekday(dateStr)}`;
  if (!Number.isFinite(untilMs)) {
    el.classList.add('warn');
    el.textContent = `${prefix} · 先填截止时间`;
    return;
  }
  const untilDate = until.slice(0, 10);
  const untilText = `${untilDate.slice(5)} ${weekday(untilDate)} ${until.slice(11)}`;
  const isPast = untilMs <= Date.now();
  const refundLine = watchStartMs() - 24 * HOUR_MS;
  const pastRefundLine = untilMs > refundLine;
  const tightBuffer = !pastRefundLine && untilMs > refundLine - 0.5 * HOUR_MS;
  el.classList.toggle('warn', isPast || pastRefundLine || tightBuffer);
  el.textContent = isPast
    ? `${prefix} · 截止 ${untilText} 已过，请改晚一点`
    : `${prefix} · 捡漏至 ${untilText}，每 ${interval} 秒轮询一次（±30% 抖动）` +
      (pastRefundLine
        ? '｜已过开场前 24 小时，抢到后不能全额退款'
        : tightBuffer
          ? '｜离全额退款线不足 30 分钟，抢到后可能来不及问人'
          : '｜抢到后至少还有 30 分钟可全额退款');
}

async function addWatchTask() {
  const date = $('task-date').value;
  const until = $('watch-until').value;
  const payload = {
    mode: 'watch',
    date,
    window: [$('from').value, $('to').value],
    courts: [...state.selectedCourts],
    courtsNeeded: state.courtsNeeded,
    mobile: $('mobile').value.trim(),
    until,
    intervalMs: Math.round(Number($('watch-interval').value) * 1000),
    confirm: $('watch-confirm').checked,
    maxPrice: Number($('watch-max').value),
  };
  if (!payload.date) return toast('先选目标日期');
  if (!payload.courts.length) return toast('请至少选 1 块场地');
  if (!until) return toast('先填截止时间');
  if (Date.parse(`${until}:00+08:00`) <= Date.now()) return toast('截止时间必须晚于当前时间');
  try {
    const data = await api('/api/task', { method: 'POST', body: JSON.stringify(payload) });
    toast(data.task.confirm ? '捡漏任务已挂上，命中自动建单' : '捡漏任务已挂上，只探路');
    await loadTasks();
  } catch (error) {
    toast(error.message);
  }
}

async function clearFinishedTasks() {
  const finished = tasksOfMode(state.tasks || []).filter((t) => !isActiveTask(t));
  if (!finished.length) return;
  try {
    await Promise.all(
      finished.map((t) => api('/api/task/remove', { method: 'POST', body: JSON.stringify({ id: t.id }) })),
    );
    toast(`已清理 ${finished.length} 条已结束任务`);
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
  const res = await api('/api/orders');
  if (seq !== state.ordersSeq) return;
  const box = $('orders');
  const hint = $('orders-hint');
  // 只展示当前登录账号的订单并同步状态；其他账号的单折叠起来，只显示下单时记录的信息
  const account = res.account || '';
  const data = account ? res.orders.filter((o) => o.account === account) : res.orders;
  const others = res.orders.filter((o) => !data.includes(o));
  $('orders-account').textContent = account ? `当前账号 ${account}` : '';
  const othersHtml = others.length
    ? `<details class="orders-other"><summary>其他账号 ${others.length} 笔（不同步状态）</summary>${others
        .map((o) => {
          const via = ORDER_VIA[o.via];
          const slotText = `${o.date.slice(5)} ${weekday(o.date)} ${(o.window || []).join('-')} · ${(o.courts || []).join('/')}`;
          return `<div class="order-row">
        <span class="o-slot"><span class="o-slot-main" title="${slotText}">${slotText}</span><code title="${o.orderId}">${o.orderId}</code></span>
        <span class="o-created">${o.at ? `建单 ${shortTime(Date.parse(o.at))}` : ''}${via ? ` · ${via}` : ''}</span>
        <span class="o-price">${money(o.price)}</span>
        <span class="o-status"><span class="chip">${o.account || '账号未知'}</span></span>
        <span class="o-actions"></span>
      </div>`;
        })
        .join('')}</details>`
    : '';
  if (!data.length) {
    box.innerHTML = `<div class="hint">当前账号还没有通过脚本下过的单</div>${othersHtml}`;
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
    .join('') + othersHtml;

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

function addDaysStr(dateStr, deltaDays) {
  const base = new Date(`${dateStr}T00:00:00+08:00`);
  const next = new Date(base.getTime() + deltaDays * 86_400_000);
  const p = (n) => String(n).padStart(2, '0');
  return `${next.getFullYear()}-${p(next.getMonth() + 1)}-${p(next.getDate())}`;
}

/** 根据「提前几天开售」和「开售时刻」，计算下一次尚未开售的目标日期 */
function nextUpcomingTargetDate(daysBefore, atHHMM) {
  const today = state.header?.today;
  if (!today) return '';
  const days = Math.max(0, Number(daysBefore) || 0);
  const at = atHHMM || '07:00';
  const todayReleaseMs = Date.parse(`${today}T${at}:00+08:00`);
  const releaseOffset = Number.isFinite(todayReleaseMs) && Date.now() < todayReleaseMs ? 0 : 1;
  return addDaysStr(today, days + releaseOffset);
}

function syncDaysPresets() {
  const days = Number($('task-days').value);
  document.querySelectorAll('[data-days-set]').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(Number(btn.dataset.daysSet) === days));
  });
}

/** 联动：修改提前天数或开售时刻时，自动把目标日期推进到下一次未开售日期 */
function syncTargetDateFromRelease({ force = false } = {}) {
  const days = Math.max(0, Number($('task-days').value) || 0);
  const at = $('task-at').value || '07:00';
  syncDaysPresets();
  const curDate = $('task-date').value;
  let curReleaseMs = NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(curDate)) {
    const relDate = addDaysStr(curDate, -days);
    curReleaseMs = Date.parse(`${relDate}T${at}:00+08:00`);
  }
  // 未手动锁死未来日期，或当前日期按新提前天数算已经过期时，自动更新为下一次即将开售的目标日期
  if (force || !state.taskDateManual || !Number.isFinite(curReleaseMs) || curReleaseMs <= Date.now()) {
    const nextDate = nextUpcomingTargetDate(days, at);
    if (nextDate) $('task-date').value = nextDate;
    if (force) state.taskDateManual = false;
  }
  updateTaskReleasePreview();
}

/** 预览「定时抢场」实际对应的开售时刻，避免算错提前天数 */
function updateTaskReleasePreview() {
  const el = $('task-release-preview');
  if (!el) return;
  const dateStr = $('task-date').value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    el.textContent = '';
    el.classList.remove('warn');
    return;
  }
  const days = Math.max(0, Number($('task-days').value) || 0);
  const at = $('task-at').value || '07:00';
  const releaseDate = addDaysStr(dateStr, -days);
  const releaseMs = Date.parse(`${releaseDate}T${at}:00+08:00`);
  const prefix = `目标 ${dateStr.slice(5)} ${weekday(dateStr)}`;
  const isPast = Number.isFinite(releaseMs) && releaseMs <= Date.now();
  el.classList.toggle('warn', isPast);
  if (isPast) {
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
      setSelectedCourts(plan.courts || []);
      if (!$('mobile').value) $('mobile').value = header.config.contactMobile || '';
      if (plan.windows[0]) {
        $('from').value = plan.windows[0][0];
        $('to').value = plan.windows[0][1];
      }
      setCourtsNeeded(plan.courtsNeeded);

      $('task-days').value = header.config.release.daysBefore;
      $('task-at').value = header.config.release.time.slice(0, 5);
      $('task-max').value = (header.config.maxPrice / 100).toFixed(0);
      $('watch-max').value = (header.config.maxPrice / 100).toFixed(0);
      syncWatchUntil();
      if (!$('task-date').value) {
        $('task-date').value =
          nextUpcomingTargetDate(header.config.release.daysBefore, $('task-at').value) ||
          state.dates[state.dates.length - 1]?.date ||
          header.today;
      }
      syncDaysPresets();
      state.initialized = true;
    }
    updateTaskReleasePreview();
    syncWatchUntil();
    updateWatchPreview();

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

$('from').addEventListener('change', () => {
  syncWindowBounds('from');
  syncWatchUntil();
  updateWatchPreview();
});
$('to').addEventListener('change', () => syncWindowBounds('to'));
document.querySelectorAll('[data-mode-set]').forEach((btn) => {
  btn.onclick = () => setBookMode(btn.dataset.modeSet);
});
document.querySelectorAll('#needed-seg [data-needed]').forEach((btn) => {
  btn.onclick = () => setCourtsNeeded(btn.dataset.needed);
});
$('court-trigger').onclick = () => setCourtPopover(!state.courtPopoverOpen);
$('court-trigger').onkeydown = (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    setCourtPopover(!state.courtPopoverOpen);
  }
};
$('courts-reset').onclick = (e) => {
  e.stopPropagation();
  setSelectedCourts(state.config?.plan?.courts || []);
  toast('已恢复默认场地顺位');
};
$('courts-clear').onclick = (e) => {
  e.stopPropagation();
  setSelectedCourts([]);
};
document.addEventListener('click', (e) => {
  if (state.courtPopoverOpen && !$('court-picker').contains(e.target)) {
    setCourtPopover(false);
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.courtPopoverOpen) setCourtPopover(false);
});

$('refresh').onclick = refreshAll;
$('orders-refresh').onclick = () => loadOrders({ forceLive: true });
$('save-defaults').onclick = saveDefaults;
$('tasks-clear-done').onclick = clearFinishedTasks;
$('preview').onclick = onPreview;
$('book').onclick = onBook;
$('task-add').onclick = addTask;
$('watch-add').onclick = addWatchTask;
$('watch-until').addEventListener('input', () => {
  state.watchUntilManual = true;
  updateWatchPreview();
});
$('watch-interval').addEventListener('input', updateWatchPreview);
$('task-date').addEventListener('input', () => {
  state.taskDateManual = true;
  updateTaskReleasePreview();
  // 换了目标日期，之前手填的截止就不再适用
  state.watchUntilManual = false;
  syncWatchUntil();
  updateWatchPreview();
});
$('task-date').addEventListener('change', () => {
  state.taskDateManual = true;
  updateTaskReleasePreview();
  updateWatchPreview();
});
$('task-days').addEventListener('input', () => syncTargetDateFromRelease());
$('task-days').addEventListener('change', () => syncTargetDateFromRelease());
$('task-at').addEventListener('input', () => syncTargetDateFromRelease());
$('task-at').addEventListener('change', () => syncTargetDateFromRelease());
document.querySelectorAll('[data-days-set]').forEach((btn) => {
  btn.onclick = () => {
    $('task-days').value = btn.dataset.daysSet;
    syncTargetDateFromRelease({ force: true });
  };
});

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
