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
  foldOpen: { matrix: false, picker: false, tasks: false },
  courtPopoverOpen: false,
  dragCourt: null,
  taskDateManual: false,
  watchUntilManual: false,
  orderLive: new Map(),
  ordersSeq: 0,
  matrixSeq: 0,
  tasksSeq: 0,
};

const $ = (id) => document.getElementById(id);

/** 不考虑的场地（A1、B1 不选，A8–A10 场地质量差，V1–V3 价格高）：场次矩阵和选场下拉里默认折叠 */
const FOLDED_COURTS = new Set(['A1', 'B1', 'A8', 'A9', 'A10', 'V1', 'V2', 'V3']);
const FOLDED_REASON = 'A1、B1 不选，A8–A10 质量差，V1–V3 价格高';
const WEEKEND_WINDOWS = [['14:00', '16:00'], ['10:00', '12:00'], ['12:00', '14:00'], ['16:00', '18:00']];
const WEEKEND_COURTS = ['B7', 'B6', 'B5', 'B4', 'B3', 'B2', 'A7', 'A6', 'A5', 'A4', 'A3', 'A2'];

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove('show'), 2600);
}

async function api(path, options) {
  const res = await (globalThis.webFetch || fetch)(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const body = await res.json().catch(() => {
    // 收到响应头不代表已经拿到提交结果。断流时不能按成功或明确拒绝处理。
    throw new Error(options?.method === 'POST' ? '服务回复不完整，请先核对处理结果，不要重复提交' : '服务回复不完整');
  });
  if (!res.ok) {
    const err = new Error(body?.error || `HTTP ${res.status}`);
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
    new Date(`${dateStr}T00:00:00Z`).getUTCDay()
  ];
}

function renderHeader() {
  const { stadium, credentials, today, watch } = state.header;
  $('stadium').textContent = stadium.name;
  $('stadium-meta').textContent = `${stadium.address}｜营业 ${stadium.workdayTime}`;
  $('today-badge').textContent = `今天 ${today}`;
  if ($('agent-pref')) $('agent-pref').hidden = !state.header?.hasPreferences;

  const badge = $('token-badge');
  if (!credentials) {
    badge.textContent = '无登录态';
    badge.className = 'badge warn';
  } else {
    const { ageMinutes: age, estimateMinutes } = credentials;
    if (!Number.isFinite(age)) {
      badge.textContent = '登录态';
      badge.className = 'badge';
    } else {
      const duration = age >= 1440 ? `${Math.floor(age / 1440)} 天` : `${age} 分钟`;
      const warn = Number.isFinite(estimateMinutes) && age >= estimateMinutes;
      badge.textContent = `登录态已观察 ${duration}${warn ? ' · 有过期风险' : ''}`;
      badge.className = warn ? 'badge warn' : 'badge ok';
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
  const seq = ++state.matrixSeq;
  $('matrix').innerHTML = '';
  $('matrix-fold').hidden = true;
  $('matrix-hint').textContent = '加载中…';
  try {
    const data = await api(`/api/matrix?date=${state.date}`);
    if (seq !== state.matrixSeq) return;
    renderMatrix(data);
  } catch (error) {
    if (seq !== state.matrixSeq) return;
    $('matrix-hint').textContent = error.message;
  }
}

function renderMatrix(data) {
  const table = $('matrix');
  table.innerHTML = '';
  let inStock = 0;
  let outOfStock = 0;
  let unknown = 0;
  let locked = 0;
  let bookable = 0;
  const folded = data.rows.filter(r => FOLDED_COURTS.has(r.court));
  const zoneOrder = { B: 0, A: 1, V: 2 };
  const visible = data.rows
    .filter(r => state.foldOpen.matrix || !FOLDED_COURTS.has(r.court))
    .map(row => ({ ...row, ...parseCourtKey(row.court) }))
    .sort((a, b) => (zoneOrder[a.group] ?? 3) - (zoneOrder[b.group] ?? 3)
      || a.group.localeCompare(b.group) || a.num - b.num);
  const cells = visible.flatMap(row => row.cells).filter(Boolean);
  const onSale = cells.filter(c => c.onSale).length;
  const pre = cells.length - onSale;
  const mixed = onSale > 0 && pre > 0;

  function highlightColumn(event) {
    const column = event.currentTarget.cellIndex;
    for (const row of table.rows) row.cells[column].classList.toggle('col-hover', event.type === 'mouseenter');
  }
  function markColumn(cell, index) {
    if (index && visible[index].group !== visible[index - 1].group) cell.dataset.zoneStart = 'true';
    cell.onmouseenter = cell.onmouseleave = highlightColumn;
  }
  const head = document.createElement('tr');
  function heading(label) {
    const th = document.createElement('th');
    th.scope = 'col';
    th.textContent = label;
    head.appendChild(th);
    return th;
  }
  heading('时间');
  visible.forEach((row, index) => markColumn(heading(row.court), index));
  const totalHead = heading(mixed ? '可订 / 库存' : onSale ? '可订' : '有库存');
  totalHead.className = 'remaining';
  totalHead.title = '只统计当前显示的场地。未开售库存不含锁定场地，+ 表示另有库存未知的场地。';
  table.appendChild(head);

  for (const [i, start] of data.columns.entries()) {
    const tr = document.createElement('tr');
    if (i > 0 && start.endsWith(':00') && Number(start.slice(0, 2)) % 2 === 0) tr.dataset.timeBreak = 'true';
    const time = document.createElement('th');
    time.scope = 'row';
    // 同一起点的场次时长不一致时，结束时间以各格详情为准。
    const ends = new Set(visible.map(row => row.cells[i]?.endTime).filter(Boolean));
    time.textContent = ends.size === 1 ? `${start}–${[...ends][0]}` : start;
    tr.appendChild(time);
    let available = 0;
    let stockCount = 0;
    let missing = 0;
    let hasSale = false;
    let hasPre = false;
    for (const [index, row] of visible.entries()) {
      const cell = row.cells[i];
      const td = document.createElement('td');
      markColumn(td, index);
      if (cell?.onSale) hasSale = true;
      if (cell) td.title = `${row.court} ${cell.startTime}-${cell.endTime}`;
      if (!cell) {
        td.className = 'cell empty';
        td.textContent = '·';
      } else if (cell.bookable) {
        available++;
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
        hasPre = true;
        const stock = cell.inventory === 1 ? '有' : cell.inventory === 0 ? '无' : '？';
        td.className = 'cell off';
        td.dataset.stock = stock;
        td.textContent = stock + (cell.locked ? '·锁' : '');
        td.title += ` · 未开售 · ${stock === '？' ? '库存未知' : stock + '库存'}${cell.locked ? ' · 已锁定' : ''}`;
        td.setAttribute('aria-label', td.title);
        if (cell.inventory === 1) {
          inStock++;
          if (cell.locked) locked++;
          else stockCount++;
        } else if (cell.inventory === 0) outOfStock++;
        else missing++;
      }
      tr.appendChild(td);
    }
    const remaining = document.createElement('td');
    remaining.className = 'remaining';
    const saleCount = hasSale ? String(available) : '—';
    const preCount = !hasPre ? '—' : missing ? (stockCount ? stockCount + '+' : '？') : String(stockCount);
    remaining.textContent = mixed ? `${saleCount} / ${preCount}` : onSale ? saleCount : preCount;
    remaining.title = [
      time.textContent, hasSale && `可订 ${available} 块`,
      hasPre && `未开售有库存且未锁定 ${stockCount} 块`, missing && `库存未知 ${missing} 块`,
    ].filter(Boolean).join(' · ');
    remaining.setAttribute('aria-label', remaining.title);
    remaining.dataset.positive = String(available + stockCount > 0);
    tr.appendChild(remaining);
    bookable += available;
    unknown += missing;
    table.appendChild(tr);
  }

  const foldedBookable = folded.reduce((n, r) => n + r.cells.filter((c) => c?.bookable).length, 0);
  const fold = $('matrix-fold');
  fold.hidden = !folded.length;
  fold.textContent = state.foldOpen.matrix
    ? `收起 ${folded.length} 块不考虑的场地`
    : `展开 ${folded.length} 块不考虑的场地（${FOLDED_REASON}）${data.summary.onSale ? ` · ${foldedBookable} 格可订` : ''}`;
  fold.onclick = () => {
    state.foldOpen.matrix = !state.foldOpen.matrix;
    renderMatrix(data);
  };

  const legend = $('matrix-legend');
  legend.dataset.sale = String(onSale > 0);
  legend.dataset.pre = String(pre > 0);
  $('matrix-hint').textContent = onSale
    ? `${data.date}｜当前显示 ${bookable}/${onSale} 格可订 · 点击可订格快速填入抢场`
    : `${data.date}｜未开售 · 有库存 ${inStock} 格${locked ? `（含锁定 ${locked} 格）` : ''}，无库存 ${outOfStock} 格${unknown ? `，未知 ${unknown} 格` : ''}`;

  const courts = data.rows.map((r) => r.court);
  if (courts.length) {
    state.availableCourts = courts;
    renderCourtPicker();
  }
}

/** 切换订场模式：立即抢场 / 定时抢场 / 捡漏 */
function setBookMode(mode) {
  if (mode !== state.mode) {
    $('card-pay').checked = false;
    $('weekend-plan').checked = false;
    $('task-confirm').checked = false;
    $('watch-confirm').checked = false;
    state.watchUntilManual = false;
  }
  state.mode = mode === 'schedule' || mode === 'watch' ? mode : 'now';
  $('book-panel').dataset.mode = state.mode;
  document.querySelectorAll('[data-mode-set]').forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.modeSet === state.mode));
  });
  syncWeekendPlan();
  if (state.tasks) renderTasks({ tasks: state.tasks });
}

function syncWeekendPlan() {
  const active = $('weekend-plan').checked;
  if (!active && $('weekend-pair').checked) {
    $('weekend-pair').checked = false;
    $('card-pay').checked = false;
  }
  $('book-panel').dataset.weekend = String(active);
  $('weekend-summary').hidden = !active;
  $('save-defaults').disabled = active;
  setCourtPopover(false);
  syncWatchUntil();
  updateWatchPreview();
  syncPayment();
}

function syncPayment() {
  const card = $('card-pay');
  const book = state.mode === 'now' || $(state.mode === 'watch' ? 'watch-confirm' : 'task-confirm').checked;
  card.disabled = !book || state.config?.cardPay !== true;
  if (card.disabled) card.checked = false;
  $('card-options').hidden = !card.checked;
  if (!card.checked) $('allow-full-price').checked = false;
  const flex = $('weekend-plan').checked && $('weekend-pair').checked;
  $('weekend-limits').hidden = !flex;
  if (flex) {
    const max = Number($(state.mode === 'watch' ? 'watch-max' : 'task-max').value);
    const cardMax = card.checked ? Math.round(Number($('card-max').value) * 100) : undefined;
    $('weekend-limits').textContent = '下方金额为双场总额，单场减半。' +
      flexLimits(Math.round(max * 100), cardMax).join('。');
  }
  $('book').textContent = card.checked ? '下单并扣储值卡' : '下单（待付款）';
  $('payment-hint').textContent = !book ? '只探路，不建单也不付款。勾选自动建单后可选支付方式。'
    : card.checked ? '仅在卡价不超过扣款上限时自动支付。未允许原价建单时，缺少合格卡价就不订。'
    : (card.disabled ? '配置未开启储值卡。' : '') + '按原价建待付款单，需在小程序付款。';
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
  const all = [...new Set([...state.availableCourts, ...state.selectedCourts])];
  // 不考虑的场地默认折叠；已经选中的照常显示
  const foldable = all.filter((c) => FOLDED_COURTS.has(c) && !state.selectedCourts.includes(c));
  const pool = state.foldOpen.picker ? all : all.filter((c) => !foldable.includes(c));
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
  if (foldable.length) {
    const label = `${state.foldOpen.picker ? '收起' : '展开'} ${foldable.length} 块不考虑的场地`;
    groupsEl.insertAdjacentHTML(
      'beforeend',
      `<div><button type="button" class="small ghost" id="courts-fold" title="${FOLDED_REASON}">${label}</button></div>`,
    );
    // 重绘会把按钮移出文档，阻止冒泡，免得外部点击判断把下拉关掉
    $('courts-fold').onclick = (e) => {
      e.stopPropagation();
      state.foldOpen.picker = !state.foldOpen.picker;
      renderCourtPicker();
    };
  }

  groupsEl.querySelectorAll('[data-opt]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      toggleCourt(btn.dataset.opt);
    };
  });
}

/** 点击矩阵可订格，快速把该时段与场地置顶填入右侧「订场」表单 */
function pickCellIntoForm(court, cell) {
  if ($('weekend-plan').checked) return toast('请先取消周末四时段，再选择单个场次');
  const fromEl = $('from');
  const toEl = $('to');
  if ([...fromEl.options].some((o) => o.value === cell.startTime)) fromEl.value = cell.startTime;
  if ([...toEl.options].some((o) => o.value === cell.endTime)) toEl.value = cell.endTime;
  setSelectedCourts([court, ...state.selectedCourts.filter((c) => c !== court)]);
  syncWatchUntil();
  updateWatchPreview();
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

function confirmBooking(payload, action, options = {
  cardPay: $('card-pay').checked,
  allowFullPrice: $('allow-full-price').checked,
  maxCardPayment: Number($('card-max').value),
}, warn = toast) {
  const validAmount = (n) => Number.isFinite(n) && n > 0 && Math.round(n * 100) / 100 === n;
  if (!validAmount(payload.maxPrice) || !(payload.maxPrice <= state.config?.maxPrice / 100)) {
    warn(`原价上限必须大于 0，最多两位小数，且不超过配置的 ${money(state.config?.maxPrice)}`);
    return false;
  }
  payload.cardPay = payload.confirm && options.cardPay;
  payload.allowFullPrice = !payload.cardPay || options.allowFullPrice;
  if (!payload.confirm) return true;
  if (payload.cardPay) {
    payload.maxCardPayment = options.maxCardPayment;
    if (!state.config.cardPay || !validAmount(payload.maxCardPayment) || payload.maxCardPayment > payload.maxPrice) {
      warn('请检查储值卡授权。扣款上限必须大于 0，最多两位小数，且不超过原价上限');
      return false;
    }
  }
  const slots = (payload.windows ?? [payload.window]).map((w) => w.join('–')).join(' › ');
  if (isFlexPlan(payload)) {
    const limits = flexLimits(Math.round(payload.maxPrice * 100),
      payload.cardPay ? Math.round(payload.maxCardPayment * 100) : undefined);
    const payment = !payload.cardPay ? '按原价建待付款单，需到小程序支付。'
      : '允许自动扣储值卡。无合格卡价时' + (payload.allowFullPrice ? '按原价建待付款单。' : '不建单。');
    return confirm(`${action} · ${payload.date} ${weekday(payload.date)}\n优先同一时段 2 块，四个时段均凑不齐再订 1 块。只建一单。\n` +
      `先 B 区再 A 区，区内按时段选场。\n${slots}\n${payload.courts.join(' › ')}\n${limits.join('\n')}\n${payment}`);
  }
  const payment = payload.cardPay
    ? `允许自动扣储值卡，最高 ¥${payload.maxCardPayment}。无合格卡价时${payload.allowFullPrice ? '按原价建待付款单' : '不建单'}。`
    : '按原价建待付款单，需到小程序支付。';
  return confirm(`${action} · ${payload.date} ${weekday(payload.date)} · ${payload.courtsNeeded} 块场\n` +
    `${payload.zoneFirst ? '先 B 区再 A 区，区内按时段选场，订到一块即停。\n' : ''}${slots}\n` +
    `${payload.courts.join(' › ')}\n原价上限 ¥${payload.maxPrice}。\n${payment}`);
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
        time: releaseTime() || '07:00:00',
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

function bookingStatus(data) {
  const paid = data.cardPay?.paid || data.order.status === 'PAID';
  const unknown = !paid && (data.paymentUnknown || data.persistenceError || data.cardPay?.unknown || data.order.status !== 'UNPAID');
  return { paid, unknown };
}

async function onBook() {
  if ($('book').disabled) return;
  const payload = { ...formPayload(), confirm: true, maxPrice: Number($('book-max').value) };
  if (!payload.date) return toast('先选目标日期');
  if (!payload.courts.length) return toast('请至少选 1 块场地');
  if (!/^1[3-9]\d{9}$/.test(payload.mobile)) return toast('手机号看起来不对');
  if (!confirmBooking(payload, '立即建单')) return;

  $('book').disabled = true;
  $('preview').disabled = true;
  const box = $('result');
  box.className = 'result';
  box.textContent = '下单中…';
  try {
    const data = await api('/api/book', { method: 'POST', body: JSON.stringify(payload) });
    const order = data.order;
    const { paid, unknown } = bookingStatus(data);
    const status = paid ? '已支付' : unknown ? '支付结果未知' : '待支付';
    box.className = unknown ? 'result err' : 'result ok';
    box.innerHTML = `<div class="order-card">
        <div>建单成功：<code>${esc(order.orderId)}</code></div>
        <div>${money(data.cardPay?.paid ? data.cardPay.payment : order.price)}｜${status}｜子订单 ${order.subOrders?.length ?? 0} 张</div>
        ${paid ? (data.cardPay?.paid ? esc(data.paymentNote) : '')
          : unknown ? '<div>请先到小程序核对原订单，切勿重复建单或付款。</div>'
          : `${data.cardPay ? `<div>储值卡支付失败：${esc(data.cardPay.error)}</div>` : ''}<div>请在 <b id="deadline">${esc(data.cancelAtText)}</b> 前到小程序支付（<span id="left"></span>）</div>`}
      </div>
      ${unknown ? '' : `<div style="margin-top:10px"><button class="small danger" id="cancel-order">${paid ? '查看退款金额' : '取消这张单'}</button></div>`}`;
    if (!paid && !unknown) startCountdown(data.cancelAt);
    if (!unknown) $('cancel-order').onclick = () => refundOrder(order.orderId);
    loadOrders();
  } catch (error) {
    box.className = 'result err';
    box.textContent = error.status ? error.message : '未收到有效建单结果，请先到小程序核对订单，切勿重复提交。';
  } finally {
    $('book').disabled = false;
    $('preview').disabled = false;
    $('card-pay').checked = false;
    syncPayment();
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
const ORDER_VIA = { web: '网页', scheduler: '定时任务', snipe: '定时任务', watch: '捡漏任务', cli: '命令行' };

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

/** 场馆时间 12-08 15:01 */
function shortTime(ms) {
  return Number.isFinite(ms) ? clockText(ms, true).slice(0, 11) : '—';
}

/** 查单结果里值得一说的：实付、退款、支付截止 */
function orderDetail(o) {
  const parts = [];
  if (o.status === 'PAID' && o.payment) parts.push(`实付 ${money(o.payment)}`);
  if (o.refund || (o.refundStatus && o.refundStatus !== 'NONE')) {
    const refundText = REFUND_STATUS[o.refundStatus] ?? o.refundStatus;
    parts.push(`退款 ${money(o.refund)}${refundText ? `（${refundText}）` : ''}`);
  }
  if (o.status === 'UNPAID' && o.orderCancelTime > Date.now()) {
    parts.push(`${shortTime(o.orderCancelTime).slice(6)} 前支付`);
  }
  return parts;
}

async function fetchCheckedOrder(path, orderId) {
  if (typeof orderId !== 'string' || !orderId || orderId.trim() !== orderId) throw new Error('订单号无效，请核对原订单');
  const data = await api(`${path}?id=${encodeURIComponent(orderId)}`);
  if (data?.order?.orderId !== orderId) throw new Error('查到的订单号与请求不符，请核对原订单');
  return data;
}

async function fetchOrderLive(orderId) {
  return (await fetchCheckedOrder('/api/order', orderId)).order;
}

async function queryOrder(orderId) {
  try {
    return await fetchOrderLive(orderId);
  } catch (error) {
    toast(error.message);
    return null;
  }
}

async function addTask(watch) {
  const button = $(watch ? 'watch-add' : 'task-add');
  if (button.disabled) return;
  const weekend = $('weekend-plan').checked;
  const flex = weekend && $('weekend-pair').checked;
  const date = $('task-date').value;
  if (!date) return toast('先选目标日期');
  const payload = {
    date,
    ...(weekend
      ? { windows: WEEKEND_WINDOWS, courts: WEEKEND_COURTS, courtsNeeded: flex ? 2 : 1, zoneFirst: true,
          ...(flex ? { allowSingleFallback: true } : {}) }
      : { window: [$('from').value, $('to').value], courts: state.selectedCourts, courtsNeeded: state.courtsNeeded }),
    mobile: $('mobile').value.trim(),
    confirm: $(watch ? 'watch-confirm' : 'task-confirm').checked,
    maxPrice: Number($(watch ? 'watch-max' : 'task-max').value),
  };
  if (!payload.courts.length) return toast('请至少选 1 块场地');
  if (watch) {
    payload.mode = 'watch';
    payload.intervalMs = Math.round(Number($('watch-interval').value) * 1000);
    if (state.watchUntilManual) {
      payload.until = $('watch-until').value;
      if (!(Date.parse(`${payload.until}:00${tz()}`) > nowMs())) return toast('截止时刻必须晚于当前时间');
    }
  } else {
    payload.daysBefore = Number($('task-days').value);
    payload.at = releaseTime();
    if (!payload.at) return toast('请填写开售时刻');
    payload.fast = $('task-fast').checked;
    const margin = $('task-margin').value.trim();
    if (margin !== '') payload.snipeMarginMs = Number(margin);
  }
  if (!confirmBooking(payload, watch ? '捡漏自动建单' : '定时自动建单')) return;
  button.disabled = true;
  try {
    const data = await api('/api/task', { method: 'POST', body: JSON.stringify(payload) });
    const action = !data.task.confirm ? '只探路' : data.task.cardPay ? '已授权自动扣卡' : '建单后需手动付款';
    toast(`${watch ? '捡漏' : '定时'}任务已挂上，${action}`);
    $(watch ? 'watch-confirm' : 'task-confirm').checked = false;
    if (!watch) $('task-margin').value = '';
    syncPayment();
    await loadTasks();
  } catch (error) {
    toast(error.message);
  } finally {
    button.disabled = false;
  }
}

const HOUR_MS = 3600_000;
const watchStartMs = () => epochAt($('task-date').value, $('from').value);
const watchEndMs = () => epochAt($('task-date').value, $('to').value);
const toLocalInput = (ms) => venueIso(ms).slice(0, 16);

function isWeekendDate(dateStr) {
  const day = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
  return day === 0 || day === 6;
}

/** 全额退款线前留的缓冲：工作日 10 分钟，周六日 0 */
function refundBufferMs(dateStr) {
  return isWeekendDate(dateStr) ? 0 : 10 * 60_000;
}

/** 截止线的基准（同 src/util.ts watchAnchorMs）：周六日取时段最后 1 小时的开场，工作日取时段开场 */
function watchAnchorMs() {
  const start = watchStartMs();
  return isWeekendDate($('task-date').value) ? Math.max(start, watchEndMs() - HOUR_MS) : start;
}

/**
 * 捡漏截止默认 = 基准的全额退款线（基准前 24 小时）再留缓冲：工作日 10 分钟决定退不退，周六日不留；已过就盯到开场。
 * 手动改过就不再自动覆盖。
 */

function syncWatchUntil() {
  if (state.watchUntilManual) return;
  if ($('weekend-plan').checked) {
    $('watch-until').value = '';
    return;
  }
  const start = watchStartMs();
  if (!Number.isFinite(start)) return;
  const line = watchAnchorMs() - 24 * HOUR_MS - refundBufferMs($('task-date').value);
  $('watch-until').value = toLocalInput(line > nowMs() ? line : start);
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
  const untilMs = Date.parse(`${until}:00${tz()}`);
  const interval = Math.max(3, Number($('watch-interval').value) || 10);
  const prefix = `目标 ${dateStr.slice(5)} ${weekday(dateStr)}`;
  if ($('weekend-plan').checked) {
    const isWknd = isWeekendDate(dateStr);
    el.classList.toggle('warn', state.watchUntilManual);
    el.textContent = `${prefix} · ` + (state.watchUntilManual
      ? `所有时段统一截止于 ${until.replace('T', ' ')}，最晚不超过各自开场`
      : isWknd
        ? '截止留空时按各时段分别停在前一天 15:00、11:00、13:00、17:00，已过线的时段跳过'
        : '截止留空时按各时段分别停在各自全额退款线前 10 分钟，已过线的时段跳过') +
      (isWknd ? '。第一小时可能无法全额退款。' : '。');
    return;
  }
  if (!Number.isFinite(untilMs)) {
    el.classList.add('warn');
    el.textContent = `${prefix} · 先填截止时间`;
    return;
  }
  const untilDate = until.slice(0, 10);
  const untilText = `${untilDate.slice(5)} ${weekday(untilDate)} ${until.slice(11)}`;
  const isPast = untilMs <= nowMs();
  const lastHour = watchAnchorMs() > watchStartMs();
  const refundLine = watchAnchorMs() - 24 * HOUR_MS;
  const pastRefundLine = untilMs > refundLine;
  const buffer = refundBufferMs(dateStr);
  const tightBuffer = !pastRefundLine && untilMs > refundLine - buffer;
  el.classList.toggle('warn', isPast || pastRefundLine || tightBuffer);
  el.textContent = isPast
    ? `${prefix} · 截止 ${untilText} 已过，请改晚一点`
    : `${prefix} · 捡漏至 ${untilText}，每 ${interval} 秒轮询一次（±30% 抖动）` +
      (pastRefundLine
        ? `｜已过${lastHour ? '最后 1 小时的' : ''}全额退款线，抢到后不能全额退款`
        : tightBuffer
          ? `｜离全额退款线不足 ${buffer / 60_000} 分钟，抢到后可能来不及决定退不退`
          : buffer
            ? `｜抢到后至少还有 ${buffer / 60_000} 分钟可全额退款`
            : lastHour
              ? '｜周末盯到最后 1 小时的全额退款线；过了第一小时的退款线再抢到，第一小时只能退 70%'
              : '｜周末不留缓冲，捡到全额退款线为止');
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
  const status = o.cardPay?.unknown ? '支付结果未知，请核对原单' : `建单时：${orderStatus(o.status).text}`;
  el.innerHTML = `<span class="chip stale">${esc(status)}</span>${note}`;
}

/** 退款：先查实时状态和可退金额，确认后才提交；未支付的单改为取消 */
async function refundOrder(orderId) {
  let preview;
  try {
    preview = await fetchCheckedOrder('/api/refund/preview', orderId);
  } catch (error) {
    return toast(error.message);
  }
  const { order, items } = preview;
  showLiveStatus(order);

  // 把确认框里展示的动作、场次和金额一起提交，服务端发现与实时状态不同就拒绝，需要重新核对。
  let question;
  let confirmed;
  if (order.status === 'UNPAID') {
    confirmed = { action: 'close' };
    question = `这张单还没支付，不用退款。\n要取消它并释放场次吗？\n\n订单 ${orderId}`;
  } else if (order.status === 'PAID') {
    const refundable = items.filter((i) => i.refundStatus === 'NONE');
    if (!refundable.length) return toast('没有可退的子订单（可能已在退款中或已退完）');
    const total = refundable.reduce((sum, i) => sum + i.refundMoney, 0);
    const refundItems = refundable.map(i => ({ subOrderId: String(i.subOrderId), refundMoney: i.refundMoney }));
    confirmed = { action: 'refund', subOrderIds: refundItems.map(i => i.subOrderId), refundMoney: total, refundItems };
    const lines = refundable.map(
      (i) => `  ${i.courtName ?? ''} ${i.startLocalDate ?? ''} ${i.startTime ?? ''}-${i.endTime ?? ''}  可退 ${money(i.refundMoney)}`,
    );
    question = `申请退款 ${money(total)}，原路退回（实付 ${money(order.payment)}）：\n${lines.join('\n')}\n\n订单 ${orderId}\n提交后不能撤回。`;
  } else {
    return toast(`订单${orderStatus(order.status).text}，不能退款`);
  }
  if (!confirm(question)) return;

  try {
    const data = await api('/api/cancel', { method: 'POST', body: JSON.stringify({ orderId, ...confirmed }) });
    const expected = confirmed.action === 'refund' ? 'refunded' : 'closed';
    if (data?.action !== expected || typeof data.message !== 'string' || !data.message.trim()) {
      throw new Error('未能核实处理结果');
    }
    toast(data.message);
  } catch (error) {
    return toast(error.status ? error.message : '没有收到处理结果，请先刷新订单核对状态，不要重复提交');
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
  const date = new Date(`${dateStr}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + deltaDays);
  return date.toISOString().slice(0, 10);
}

function releaseTime() {
  const at = $('task-at').value;
  return at.length === 5 ? at + ':00' : at;
}

/** 根据「提前几天开售」和「开售时刻」，计算下一次尚未开售的目标日期 */
function nextUpcomingTargetDate(daysBefore, at) {
  const today = state.header?.today;
  if (!today) return '';
  const days = Math.max(0, Number(daysBefore) || 0);
  const todayReleaseMs = epochAt(today, at || '07:00');
  const releaseOffset = Number.isFinite(todayReleaseMs) && nowMs() < todayReleaseMs ? 0 : 1;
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
    curReleaseMs = epochAt(relDate, at);
  }
  // 未手动锁死未来日期，或当前日期按新提前天数算已经过期时，自动更新为下一次即将开售的目标日期
  if (force || !state.taskDateManual || !Number.isFinite(curReleaseMs) || curReleaseMs <= nowMs()) {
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
  const releaseMs = epochAt(releaseDate, at);
  const prefix = `目标 ${dateStr.slice(5)} ${weekday(dateStr)}`;
  const isPast = Number.isFinite(releaseMs) && releaseMs <= nowMs();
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
    const changed = state.header?.agentScope && state.header.agentScope !== header.agentScope;
    state.header = header;
    state.config = header.config;
    state.dates = header.days;
    if (changed) {
      globalThis.bookingAgent?.onReady?.();
      for (const id of ['task-confirm', 'task-fast', 'watch-confirm', 'card-pay', 'allow-full-price', 'weekend-plan', 'weekend-pair'])
        $(id).checked = false;
      for (const id of ['task-max', 'watch-max', 'book-max', 'card-max', 'task-margin', 'mobile', 'task-date']) $(id).value = '';
      state.watchUntilManual = state.taskDateManual = false;
      state.date = null;
      setSelectedCourts([]);
      syncWeekendPlan();
    }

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
      $('task-at').value = header.config.release.time;
      for (const id of ['book-max', 'task-max', 'watch-max']) {
        $(id).value = $(id).max = String(header.config.maxPrice / 100);
      }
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
    syncPayment();

    renderHeader();
    renderDates();
    globalThis.bookingAgent?.onReady?.();
    await Promise.all([loadMatrix(), loadOrders(), loadTasks()]);
    globalThis.bookingAgent?.syncTasks?.();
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
$('to').addEventListener('change', () => {
  syncWindowBounds('to');
  syncWatchUntil();
  updateWatchPreview();
});
$('weekend-plan').onchange = () => {
  state.watchUntilManual = false;
  syncWeekendPlan();
};
$('weekend-pair').onchange = () => {
  if (!$('weekend-pair').checked) $('card-pay').checked = false;
  syncPayment();
};
for (const id of ['task-max', 'watch-max', 'card-max']) $(id).oninput = syncPayment;
for (const id of ['task-confirm', 'watch-confirm', 'card-pay']) $(id).onchange = syncPayment;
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
$('task-add').onclick = () => addTask(false);
$('watch-add').onclick = () => addTask(true);
$('watch-until').addEventListener('input', () => {
  state.watchUntilManual = Boolean($('watch-until').value);
  updateWatchPreview();
});
$('watch-until').onchange = () => {
  syncWatchUntil();
  updateWatchPreview();
};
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
// 任务面板刷新链：平时 5 秒，开售前后和建单中每秒（见 tasks.js taskPollDelay）
setTimeout(pollTasks, 5_000);

// 显式桥接主控制台与订场助手弹窗，填入参数时不自动勾选任何交易授权。
globalThis.bookingWorkbench = {
  findWaitingTasks(date) {
    return (state.tasks || []).filter((t) => t.date === date && t.status === 'waiting' && !t.creatingAt);
  },
  fillFromDraft(draft) {
    if (!draft?.params) return false;
    const { action, params } = draft;
    const { date, window: slot, windows, courts, courtsNeeded, maxPrice } = params;
    const reject = message => {
      $('agent-error').textContent = message + '，未改动主表单。';
      return false;
    };
    const targetMode = action === 'watch' ? 'watch' : action === 'release' ? 'schedule' : 'now';
    const isWeekendPreset = Boolean(params.zoneFirst);
    if (!date || !Array.isArray(courts) || ![1, 2, 3, 4].includes(courtsNeeded) ||
        courts.length < courtsNeeded || new Set(courts).size !== courts.length)
      return reject('请核对本次日期、场地和块数');
    if (targetMode === 'schedule' && (!Number.isInteger(params.daysBefore) || !params.at))
      return reject('请核对本次定时开抢时间');
    if (targetMode === 'watch' && (!params.until || !Number.isInteger(params.intervalMs / 1000)))
      return reject('请核对本次捡漏截止时间和间隔');
    // 周末预设会替换整份时段和名单，双场选项还会允许单场回退。核对完再切换表单。
    if (isWeekendPreset) {
      if (targetMode === 'now' || courtsNeeded !== 1 || JSON.stringify(windows) !== JSON.stringify(WEEKEND_WINDOWS) ||
          JSON.stringify(courts) !== JSON.stringify(WEEKEND_COURTS))
        return reject('主表单的周末预设无法保留本次时段、场地顺序或块数');
    } else if (windows || !slot || ![...($('from').options || [])].some(o => o.value === slot[0]) ||
        ![...($('to').options || [])].some(o => o.value === slot[1])) {
      return reject('主表单无法完整保留本次时段');
    }
    if (targetMode === 'now' && !state.dates.some(d => d.date === date))
      return reject('主表单的场次矩阵没有这一天');
    if (draft.inventory?.cardPrice !== undefined)
      return reject('主表单无法保留本次卡价试算条件');

    setBookMode(targetMode);
    $('weekend-plan').checked = isWeekendPreset;
    $('weekend-pair').checked = false;
    syncWeekendPlan();
    if (!isWeekendPreset) {
      $('from').value = slot[0];
      $('to').value = slot[1];
      setSelectedCourts(courts);
      setCourtsNeeded(courtsNeeded);
    }
    const amount = maxPrice == null ? '' : String(maxPrice);
    if (targetMode === 'now') {
      state.date = date;
      renderDates();
      loadMatrix();
      $('book-max').value = amount;
    } else {
      $('task-date').value = date;
      state.taskDateManual = true;
      if (targetMode === 'schedule') {
        $('task-max').value = amount;
        $('task-margin').value = '';
        $('task-days').value = String(params.daysBefore);
        $('task-at').value = params.at;
        syncDaysPresets();
        updateTaskReleasePreview();
      } else {
        $('watch-max').value = amount;
        $('watch-interval').value = String(params.intervalMs / 1000);
        $('watch-until').value = params.until;
        state.watchUntilManual = true;
        updateWatchPreview();
      }
    }
    for (const id of ['task-confirm', 'task-fast', 'watch-confirm', 'card-pay', 'allow-full-price']) {
      if ($(id)) $(id).checked = false;
    }
    $('card-max').value = '';
    syncPayment();
    $('book-panel')?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
    toast('已填入主页面表单，请核对授权后提交');
    return true;
  },
};

// 跨日只更新场馆日期，避免页面空闲时每分钟查询场馆和余场。
setInterval(() => {
  if (!state.header) return;
  const today = venueIso(nowMs()).slice(0, 10);
  if (today !== state.header.today) {
    state.header.today = today;
    $('today-badge').textContent = `今天 ${today}`;
  }
}, 60_000);
