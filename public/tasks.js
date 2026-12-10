/*
 * 定时任务 / 捡漏任务面板（2026-12-11 按 Gemini 4 Neon 方案做的第一期：只改网页，数据全部取自 GET /api/tasks 现有字段）
 * 分四层：需立即核对（结果未知）› 进行中 › 今日战果（12 小时内）› 已结束（默认折叠）
 * 用到 app.js 里的 state、$、api、toast、money、weekday、queryOrder、liveStatus、orderDetail（调用时 app.js 已加载）
 */

/** 同 src/domain.ts WATCH_SLOW_INTERVAL_MS：离最早时段开场 36 小时以外，捡漏每 60 秒查一次 */
const WATCH_SLOW_MS = 60_000;
/** 成功的单在「今日战果」里留 12 小时 */
const RECENT_MS = 12 * 3600_000;
/** 卡片内「确认取消」多久不点自动复原 */
const CANCEL_CONFIRM_MS = 5_000;

/** 按服务端时钟算的当前时刻（每次拉任务列表时用返回的 now 校准） */
const nowMs = () => Date.now() + (state.serverOffset || 0);
const tz = () => state.tz || '+08:00';
const epochAt = (date, hhmm) => Date.parse(`${date}T${hhmm}:00${tz()}`);
const esc = (s) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
/** 每张卡片的界面状态（展开、滚动、确认中），不随 5 秒刷新重置 */
const taskUI = (id) => ((state.taskUI ||= {})[id] ||= {});

/** 毫秒时刻按服务端时区写成 HH:MM:SS，withDate 时前面带 MM-DD */
function clockText(ms, withDate = false) {
  const [hh, mm] = tz().replace(/[+-]/, '').split(':').map(Number);
  const sign = tz().startsWith('-') ? -1 : 1;
  const iso = new Date(ms + sign * (hh * 60 + mm) * 60_000).toISOString();
  return withDate ? `${iso.slice(5, 10)} ${iso.slice(11, 19)}` : iso.slice(11, 19);
}

/** 今天 07:00 / 明天 07:00 / 12-14 07:00 */
function dayClock(ms) {
  const day = (t) => clockText(t, true).slice(0, 5);
  const label = day(ms) === day(nowMs()) ? '今天' : day(ms) === day(nowMs() + 86_400_000) ? '明天' : day(ms);
  return `${label} ${clockText(ms).slice(0, 5)}`;
}

function leftText(left) {
  const h = Math.floor(left / 3600000);
  const m = Math.floor((left % 3600000) / 60000);
  const sec = Math.floor((left % 60000) / 1000);
  return h > 0 ? `${h} 小时 ${m} 分` : m > 0 ? `${m} 分 ${sec} 秒` : `${sec} 秒`;
}

/** 时段紧凑写法：整点 14:00-16:00 → 14–16 */
const windowText = ([s, e]) =>
  s.endsWith(':00') && e.endsWith(':00') ? `${s.slice(0, 2)}–${e.slice(0, 2)}` : `${s}–${e}`;

const isActiveTask = (t) => t.status === 'waiting' || t.status === 'running';

/** 当前 Tab 对应的任务：定时抢场看定时任务，捡漏看捡漏任务，立即抢场不展示任务 */
function tasksOfMode(tasks, mode = state.mode) {
  if (mode === 'watch') return tasks.filter((t) => t.mode === 'watch');
  if (mode === 'schedule') return tasks.filter((t) => t.mode !== 'watch');
  return [];
}

/**
 * 结果未知：建单请求发出了但没拿到结论，必须到小程序核对、不能重复下单。
 * 三条路径的文案：scheduler.ts 写「建单结果未知」「服务重启时建单结果未知」，domain.ts OrderUnknownError 写「没拿到结果」
 */
const isUnknownTask = (t) => t.status === 'failed' && /结果未知|没拿到结果/.test(t.message || '');

/** 准点狙击：极速 + 真下单 + 每次 1 块（同 scheduler.ts canSnipe） */
const isSnipeTask = (t) => t.mode !== 'watch' && t.fast && t.confirm && t.plan.courtsNeeded === 1;

/** 成功单的付款情况：先看「查订单」查到的实时状态，再看建单后那条付款日志（domain.ts paymentNote 的三种写法） */
function payState(task) {
  const live = task.orderId && state.orderLive?.get(task.orderId)?.order;
  if (live) {
    if (live.status === 'UNPAID') return { live, paid: false, deadline: live.orderCancelTime || null };
    const closed = live.status === 'CLOSED' || live.refundStatus === 'FULLY';
    return { live, paid: live.status === 'PAID', closed, text: liveStatus(live).text };
  }
  const line = [...task.logs].reverse().find((l) => /^(已用储值卡支付|储值卡支付失败|请在 .+ 前到小程序)/.test(l.text));
  if (!line) return null;
  if (line.text.startsWith('已用储值卡支付')) return { paid: true, text: line.text };
  const m = line.text.match(/请在 (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) 前/);
  return { paid: false, deadline: m ? Date.parse(`${m[1]}T${m[2]}${tz()}`) : null, text: line.text };
}

/** 订到的场和时段：轮询命中看「命中 …」日志，准点狙击看「狙击：」里最后一发（打中就停） */
function bookedOf(task) {
  const logs = [...task.logs].reverse();
  const hit = logs.find((l) => l.text.startsWith('命中 '))?.text.match(/^命中 (\S+?)：(\S+?)，/);
  if (hit) return { window: hit[1], courts: hit[2] };
  const shots = logs.find((l) => l.text.startsWith('狙击：'))?.text;
  const courts = shots ? [...shots.matchAll(/#\d+ (\S+) 发/g)].map((m) => m[1]) : [];
  return { window: task.plan.windows[0].join('-'), courts: courts.at(-1) || '' };
}

/** 捡漏节奏：离最早时段开场 36 小时以外每 60 秒查一次，之后按任务间隔（同 domain.ts watchHotFrom），都带 ±30% 抖动 */
function watchPace(task) {
  const hotFrom = Math.min(...task.plan.windows.map(([s]) => epochAt(task.date, s))) - 36 * 3600_000;
  const hot = nowMs() >= hotFrom;
  return { hot, hotFrom, base: hot ? task.intervalMs : Math.max(task.intervalMs, WATCH_SLOW_MS) };
}

/** 捡漏各时段：停在开场前 cutoffBeforeStartMs（缺省挂法是 24.5 小时），没设就停在开场；都不晚于 until */
function watchWindows(task) {
  const now = nowMs();
  return task.plan.windows.map((w, i) => {
    const stopAt = Math.min(epochAt(task.date, w[0]) - (task.cutoffBeforeStartMs || 0), task.until || Infinity);
    return { rank: i + 1, w, stopAt, active: now < stopAt };
  });
}

/** 分层：p0 需立即核对 › p1 进行中 › p2 今日战果 › p3 已结束 */
function sectionOf(task) {
  if (isUnknownTask(task)) return 'p0';
  if (isActiveTask(task)) return 'p1';
  if (task.status === 'success' && task.orderId) {
    if (unpaidDue(task) || nowMs() - (task.finishedAt || 0) < RECENT_MS) return 'p2';
  }
  return 'p3';
}

/** 状态标签：文字 + 色调（色调也决定卡片左边条的颜色） */
function badgeOf(task) {
  const watch = task.mode === 'watch';
  const msg = task.message || '';
  if (isUnknownTask(task)) return { text: '⚠ 结果未知', tone: 'unknown' };
  if (task.status === 'waiting') return { text: watch ? '等待中' : '等待开售', tone: 'waiting' };
  if (task.status === 'running') {
    if (task.creatingAt) return { text: '建单中', tone: 'running' };
    if (!watch) return { text: '抢场中', tone: 'running' };
    if (task.loginPaused) return { text: '❚❚ 登录态暂停', tone: 'paused' };
    const pace = watchPace(task);
    return pace.hot
      ? { text: `热轮询 · ~${Math.round(pace.base / 1000)}s`, tone: 'running' }
      : { text: `慢速 · ~${Math.round(pace.base / 1000)}s`, tone: 'slow' };
  }
  if (task.status === 'success') {
    if (!task.orderId) return { text: /只探路/.test(msg) ? '探路命中' : '已有订单', tone: 'muted' };
    const pay = payState(task);
    if (pay?.closed) return { text: pay.text, tone: 'muted' };
    if (pay && !pay.paid) {
      return pay.deadline > nowMs() ? { text: '已建单 · 待付款', tone: 'paused' } : { text: '付款已超时', tone: 'muted' };
    }
    return { text: watch ? '✓ 捡漏成功' : '✓ 抢场成功', tone: 'success' };
  }
  if (task.status === 'cancelled') return { text: '已取消', tone: 'muted' };
  if (/超过上限/.test(msg)) return { text: '超上限', tone: 'failed' };
  if (watch) return { text: /没捡到/.test(msg) ? '截止未捡到' : '失败', tone: 'failed' };
  return { text: /没凑够|没中/.test(msg) ? '没抢到' : '失败', tone: 'failed' };
}

/** 定时任务的下一步（同 scheduler.ts：狙击 T-5 分预检 → T-90 秒备单 → T-60 秒校时 → T-15 秒复核；普通 T-5 分预检 → T-5 秒预热） */
function nextStep(task) {
  const T = task.releaseAt;
  const steps = isSnipeTask(task)
    ? [[T - 300_000, '预检登录态'], [T - 90_000, '备单'], [T - 60_000, '校时'], [T - 15_000, '复核校时并保活'], [T, '开枪']]
    : [[T - 300_000, '预检登录态'], [T - 5_000, '预热连接'], [T, '开抢']];
  const next = steps.find(([at]) => at > nowMs());
  return next && { at: next[0], label: next[1] };
}

/** 定时任务开售前后的关键步骤日志（预检、备单、校时、第一发、狙击……） */
const KEY_LOG = /^(预检|备单|开售前|校时|复核校时|第一发|狙击|连接预热|开抢)/;

/** 卡片里每秒刷新的那块：捡漏是心跳带，定时任务是倒计时和下一步 */
function liveHTML(task) {
  const now = nowMs();
  if (task.mode === 'watch') {
    if (task.status !== 'running' || task.loginPaused || task.creatingAt) return '';
    const pace = watchPace(task);
    const sec = Math.round(pace.base / 1000);
    const paceText = pace.hot
      ? `每 ${sec} 秒 ±30%`
      : `每 ${sec} 秒 · ${dayClock(pace.hotFrom)} 起提速到每 ${Math.round(task.intervalMs / 1000)} 秒`;
    const sub = `<div class="hb-sub"><span class="nw">${paceText}</span><span class="nw">距截止 ${leftText(Math.max(0, (task.until || 0) - now))}</span></div>`;
    const last = task.polls?.at(-1);
    if (!last) {
      return `<div class="hb"><span class="hb-dot"></span><span class="nw">已查 ${task.attempts || 0} 次</span><span class="nw">等待第一次查询…</span></div>${sub}`;
    }
    const ago = Math.max(0, now - last.at);
    const stale = ago > pace.base * 1.3 + 10_000;
    const ms = last.text.match(/(\d+)ms$/)?.[1];
    const next = Math.max(0, Math.round((last.at + pace.base - now) / 1000));
    return `<div class="hb${stale ? ' stale' : ''}">
        <span class="hb-dot"></span>
        <span class="nw">已查 ${task.attempts || 0} 次</span>
        <span class="nw">上次 ${Math.round(ago / 1000)} 秒前${ms ? ` · ${ms}ms` : ''}</span>
        <span class="nw">${stale ? '⚠ 好久没有新查询，看看服务和网络' : next > 0 ? `下次 ~${next} 秒` : '即将查询'}</span>
      </div>
      <div class="hb-bar"><i style="width:${Math.min(100, (ago / pace.base) * 100).toFixed(0)}%"></i></div>${sub}`;
  }
  if (!isActiveTask(task)) return '';
  const T = task.releaseAt;
  if (now >= T) return `<div class="cd">开售后 <b>${Math.round((now - T) / 1000)} 秒</b> · 正在抢</div>`;
  const step = task.status === 'waiting' && nextStep(task);
  return `<div class="cd"><span class="nw">距开售 <b>${leftText(T - now)}</b></span><span class="nw">开售 ${clockText(T, true)}</span>${
    step ? `<span class="nw">下一步 ${clockText(step.at)} ${step.label}</span>` : ''
  }${task.status === 'running' ? '<span class="nw">准点狙击就位</span>' : ''}</div>`;
}

/** 横幅：结果未知（红）、建单中（蓝）、登录态暂停（黄） */
function bannerHTML(task) {
  if (isUnknownTask(task)) {
    const why = task.message.match(/（(.+?)）/)?.[1];
    return `<div class="task-banner danger">建单请求发出了但没拿到结果，服务端可能已经建单。先到小程序「我的 → 场馆订单」核对，<b>别重复下单</b>。<div class="banner-msg">${why ? `原因：${esc(why)}` : esc(task.message)}</div></div>`;
  }
  if (!isActiveTask(task)) return '';
  if (task.creatingAt) {
    const text = isSnipeTask(task) ? '准点狙击中，建单请求随时发出（不能取消）' : '命中空场，正在建单付款…（不能取消）';
    return `<div class="task-banner info">${text}</div>`;
  }
  if (task.loginPaused) {
    return `<div class="task-banner warn">登录态失效，捡漏已暂停。在终端运行 <code>npm run token</code> 重新导入后自动继续 <button type="button" class="small" data-copy="npm run token">复制命令</button></div>`;
  }
  return '';
}

/** 捡漏各时段的小方块：[1] 14–16 › [2] 10–12，已停的划掉，悬停看停止时刻 */
function windowsHTML(task) {
  const wins = watchWindows(task);
  const live = wins.filter((w) => w.active);
  const chips = wins
    .map((w) => {
      const title = `${w.active ? '盯到' : '已停于'} ${clockText(w.stopAt, true).slice(0, 11)}`;
      return `<span class="win-chip${w.active ? '' : ' off'}" title="${title}"><i>${w.rank}</i>${windowText(w.w)}</span>`;
    })
    .join('<span class="sep">›</span>');
  const sum = isActiveTask(task)
    ? `<div class="task-sub">${live.length}/${wins.length} 时段在盯${live.length ? ` · 最晚盯到 ${clockText(Math.max(...live.map((w) => w.stopAt)), true).slice(0, 11)}` : ''}</div>`
    : '';
  return `<div class="win-chips">${chips}</div>${sum}`;
}

/** 场地优先级：默认显示前 4 块，其余点开 */
function courtsHTML(task) {
  const courts = task.plan.courts;
  const open = taskUI(task.id).courtsOpen;
  const shown = open ? courts : courts.slice(0, 4);
  const more = courts.length - shown.length;
  const toggle =
    courts.length > 4
      ? ` <button type="button" class="link" data-courts="${task.id}">${open ? '收起 ▴' : `+${more} ▾`}</button>`
      : '';
  return `<div class="task-courts">场地 ${shown.join(' › ')}${toggle}</div>`;
}

/** 标签：抢法、是否真下单、价格上限 */
function flagsHTML(task) {
  const chips = [];
  if (task.mode !== 'watch') chips.push(isSnipeTask(task) ? '准点狙击' : task.fast ? '极速轮询' : '定时轮询');
  chips.push(task.confirm ? '自动建单' : '<span class="chip warn dashed">只探路 · 不下单</span>');
  chips.push(`上限 ${money(task.maxPrice)}`);
  return `<div class="task-flags">${chips.map((c) => (c.startsWith('<') ? c : `<span class="chip">${c}</span>`)).join('')}</div>`;
}

/** 关键步骤：开售前 5 分钟起和结果未知时摆在卡片上，不用翻日志 */
function keyLogsHTML(task) {
  if (task.mode === 'watch') return '';
  const show = isUnknownTask(task) || (isActiveTask(task) && nowMs() >= task.releaseAt - 300_000);
  const lines = show ? task.logs.filter((l) => KEY_LOG.test(l.text)).slice(-6) : [];
  if (!lines.length) return '';
  return `<div class="key-logs">${lines.map((l) => `<div><time>${clockText(l.at)}</time>${esc(l.text)}</div>`).join('')}</div>`;
}

/** 付款那一行：查过订单的按实时状态，否则按建单后那条付款日志 */
function payLineHTML(task, pay) {
  if (pay?.live) {
    const st = liveStatus(pay.live);
    const at = state.orderLive.get(task.orderId)?.fetchedAt || Date.now();
    return `<span class="chip ${st.tone}">${st.text}</span> ${orderDetail(pay.live).join(' · ')}<span class="faint"> · ${shortTime(at).slice(6)} 查询</span>`;
  }
  if (pay?.paid) {
    const balance = pay.text.match(/余额 (¥[\d,.]+)/)?.[1];
    return `<span class="pay-ok">● 储值卡已付款</span>${balance ? ` · 余额 ${balance}` : ''}`;
  }
  if (pay && pay.deadline > nowMs()) {
    const why = pay.text?.match(/^储值卡支付失败（(.+?)）/)?.[1];
    return `<span class="pay-due">● 待付款：${clockText(pay.deadline).slice(0, 5)} 前到小程序支付，还剩 ${leftText(pay.deadline - nowMs())}</span>${
      why ? `<span class="faint">卡付失败：${esc(why)}</span>` : ''
    }`;
  }
  if (pay) return '<span class="faint">付款截止已过，没付的单会自动取消，点「查订单」确认</span>';
  return '<span class="faint">付款情况不明，点「查订单」确认</span>';
}

/** 结果：成功建单的显示订到的场和付款情况，其余已结束的显示结束原因 */
function resultHTML(task) {
  if (isUnknownTask(task) || isActiveTask(task)) return '';
  if (task.status !== 'success' || !task.orderId) {
    return task.message ? `<div class="task-msg">${esc(task.message)}</div>` : '';
  }
  const b = bookedOf(task);
  return `<div class="task-win${unpaidDue(task) ? ' due' : ''}">
      <div><b>${esc(b.courts || '场地见订单')}</b> · ${esc(b.window)}${task.price != null ? ` · ${money(task.price)}` : ''}<span class="faint"> · 订单 …${esc(task.orderId.slice(-6))}</span></div>
      <div class="win-pay">${payLineHTML(task, payState(task))}</div>
    </div>`;
}

/** 执行日志：事件和捡漏查询流水按时间合并；可只看事件；停在底部时跟着最新一行走，往上翻了就停住并提示新来几条 */
function logsHTML(task) {
  const ui = taskUI(task.id);
  const watch = task.mode === 'watch';
  const active = isActiveTask(task);
  const polls = ui.filter === 'events' ? [] : (task.polls || []).map((p) => ({ ...p, poll: true }));
  const lines = [...task.logs, ...polls].sort((a, b) => a.at - b.at);
  const open = ui.logsOpen ?? (watch && active);
  const seg = (value, label) =>
    `<button type="button" data-filter="${task.id}" data-value="${value}" class="${(ui.filter || 'all') === value ? 'on' : ''}">${label}</button>`;
  const fresh = ui.pinned === false ? lines.filter((l) => l.at > (ui.seenAt || 0)).length : 0;
  const follow = open && active ? `<span class="follow" data-follow-box="${task.id}">${followHTML(task.id, fresh)}</span>` : '';
  const head = `<div class="logs-head">
      <button type="button" class="link" data-logs-toggle="${task.id}" data-open="${open ? 1 : 0}">日志 (${task.logs.length}) ${open ? '▴' : '▾'}</button>
      ${open && task.polls?.length ? `<span class="seg">${seg('all', '全部')}${seg('events', '仅事件')}</span>` : ''}
      ${follow}
    </div>`;
  if (!open) return head;
  const size = watch && active ? (watchPace(task).hot ? ' hot' : ' slow') : '';
  const body = lines
    .map((l) => {
      if (!l.poll) return `${clockText(l.at)} ${esc(l.text)}`;
      const m = l.text.match(/^第 (\d+) 次查询 · (\d+)ms$/);
      return `<span class="log-poll">${clockText(l.at)} ${m ? `#${m[1]} ${m[2]}ms` : esc(l.text)}</span>`;
    })
    .join('\n');
  return `${head}<pre class="task-logs${size}" data-logs="${task.id}" data-last="${lines.at(-1)?.at || 0}">${body || '（暂无日志）'}</pre>`;
}

/** 操作：取消要在卡片里再点一次确认（5 秒不点复原），建单中锁住；结果未知的移除前要强确认 */
function actionsHTML(task) {
  const ui = taskUI(task.id);
  const out = [];
  if (isActiveTask(task)) {
    if (task.creatingAt) out.push('<span class="chip lock">🔒 建单中</span>');
    else if (ui.confirmAt && Date.now() - ui.confirmAt < CANCEL_CONFIRM_MS) {
      out.push(`<button type="button" class="small danger" data-cancel-yes="${task.id}">确认取消</button>`);
      out.push(`<button type="button" class="small ghost" data-cancel-no="${task.id}">算了</button>`);
    } else out.push(`<button type="button" class="small" data-cancel="${task.id}">取消</button>`);
  }
  if (task.orderId) out.push(`<button type="button" class="small" data-order="${task.id}">查订单</button>`);
  if (isUnknownTask(task)) out.push(`<button type="button" class="small" data-remove="${task.id}" data-strong="1">已核对，移除</button>`);
  else if (!isActiveTask(task)) out.push(`<button type="button" class="small ghost" data-remove="${task.id}">移除</button>`);
  return `<div class="task-actions">${out.join('')}</div>`;
}

function cardHTML(task) {
  const watch = task.mode === 'watch';
  const badge = badgeOf(task);
  // 捡漏进行中时段用小方块（能看出哪些已停），其余情况时段直接写在标题里
  const chips = watch && isActiveTask(task);
  const wins = chips ? '' : ` ${task.plan.windows.map((w) => `<span class="nw">${windowText(w)}</span>`).join(' › ')}`;
  return `<div class="task tone-${badge.tone}" data-task="${task.id}">
      <div class="task-head">
        <span class="task-title"><span class="nw">${task.date.slice(5)} ${weekday(task.date)}</span>${wins} <span class="nw">· ${task.plan.courtsNeeded} 块</span></span>
        <span class="task-badge">${badge.text}</span>
      </div>
      ${bannerHTML(task)}
      ${chips ? windowsHTML(task) : ''}
      ${courtsHTML(task)}
      ${sectionOf(task) === 'p3' ? '' : flagsHTML(task)}
      <div class="task-live" data-countdown="${task.id}">${liveHTML(task)}</div>
      ${keyLogsHTML(task)}
      ${resultHTML(task)}
      ${logsHTML(task)}
      ${actionsHTML(task)}
    </div>`;
}

/** 进行中的排序：定时任务按开售先后；捡漏按 建单中 › 登录态暂停 › 热轮询 › 慢速，再按截止先后 */
function activeOrder(t) {
  if (t.mode !== 'watch') return [0, t.releaseAt];
  const bucket = t.creatingAt ? 0 : t.loginPaused ? 1 : watchPace(t).hot ? 2 : 3;
  return [bucket, t.until || 0];
}

const SECTION_TITLE = { p0: '需立即核对', p1: '进行中', p2: '今日战果' };

function renderTasks(data) {
  state.tasks = data.tasks;
  // Tab 上标出进行中的任务数；有结果未知的标红（没有进行中的就显示「!」）
  document.querySelectorAll('[data-mode-set]').forEach((btn) => {
    const mine = tasksOfMode(data.tasks, btn.dataset.modeSet);
    const active = mine.filter(isActiveTask).length;
    const alert = mine.some(isUnknownTask);
    if (active || alert) btn.dataset.count = active ? String(active) : '!';
    else delete btn.dataset.count;
    if (alert) btn.dataset.alert = '1';
    else delete btn.dataset.alert;
  });

  const watchMode = state.mode === 'watch';
  $('tasks-panel').hidden = state.mode === 'now';
  $('tasks-title').textContent = watchMode ? '捡漏任务' : '定时任务';
  const tasks = tasksOfMode(data.tasks);
  const box = $('tasks');
  const clearable = tasks.filter(canClear);
  const clearBtn = $('tasks-clear-done');
  clearBtn.hidden = clearable.length === 0;
  clearBtn.textContent = `清理已结束 (${clearable.length})`;
  if (!tasks.length) {
    box.innerHTML = `<div class="hint">还没有${watchMode ? '捡漏' : '定时'}任务，填好上面的参数即可挂上。</div>`;
    return;
  }

  const groups = { p0: [], p1: [], p2: [], p3: [] };
  for (const t of tasks) groups[sectionOf(t)].push(t);
  const byFinish = (a, b) => (b.finishedAt || 0) - (a.finishedAt || 0);
  groups.p0.sort(byFinish);
  groups.p1.sort((a, b) => {
    const [x, y] = [activeOrder(a), activeOrder(b)];
    return x[0] - y[0] || x[1] - y[1];
  });
  groups.p2.sort((a, b) => unpaidDue(b) - unpaidDue(a) || byFinish(a, b));
  groups.p3.sort(byFinish);

  const html = ['p0', 'p1', 'p2']
    .filter((k) => groups[k].length)
    .map((k) => `<div class="task-section ${k}">${SECTION_TITLE[k]} · ${groups[k].length}</div>${groups[k].map(cardHTML).join('')}`);
  // 已结束的默认折叠成一行摘要，展开后排在最后
  if (groups.p3.length) {
    const counts = {};
    for (const t of groups.p3) counts[badgeOf(t).text] = (counts[badgeOf(t).text] || 0) + 1;
    const open = state.foldOpen.tasks;
    const label = open
      ? `收起 ${groups.p3.length} 个已结束的任务`
      : `已结束 ${groups.p3.length} 个（${Object.entries(counts).map(([s, n]) => `${s} ${n}`).join(' · ')}）▾`;
    html.push(`<button type="button" class="small ghost tasks-fold" data-fold="1">${label}</button>`);
    if (open) html.push(groups.p3.map(cardHTML).join(''));
  }
  box.innerHTML = html.join('');

  // 日志框：跟随中的滚到最底，往上翻过的回到原位置
  box.querySelectorAll('[data-logs]').forEach((el) => {
    const ui = taskUI(el.dataset.logs);
    el.scrollTop = ui.pinned === false ? ui.scrollTop || 0 : el.scrollHeight;
    el.onscroll = () => onLogScroll(el, ui);
  });
}

/** 已建单、没付款、付款截止还没过 */
function unpaidDue(t) {
  const pay = t.status === 'success' && t.orderId ? payState(t) : null;
  return Boolean(pay && !pay.paid && !pay.closed && pay.deadline > nowMs());
}

/** 「清理已结束」只清能放心清的：结果未知的、待付款还没过截止的都留着 */
const canClear = (t) => !isActiveTask(t) && !isUnknownTask(t) && !unpaidDue(t);

async function clearFinishedTasks() {
  const list = tasksOfMode(state.tasks || []).filter(canClear);
  if (!list.length) return;
  try {
    await Promise.all(list.map((t) => api('/api/task/remove', { method: 'POST', body: JSON.stringify({ id: t.id }) })));
    toast(`已清理 ${list.length} 条已结束任务`);
  } catch (error) {
    toast(error.message);
  }
  await loadTasks();
}

/** 日志框滚动：滚到底就跟随最新；往上翻就停住，记下看到了哪一行 */
function onLogScroll(el, ui) {
  ui.scrollTop = el.scrollTop;
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 6;
  if (atBottom === (ui.pinned !== false)) return;
  ui.pinned = atBottom;
  ui.seenAt = atBottom ? undefined : Number(el.dataset.last);
  const box = el.closest('.task')?.querySelector('[data-follow-box]');
  if (box) box.innerHTML = followHTML(el.dataset.logs, 0);
}

/** 跟随提示：● 实时跟随 / ↓ 回到最新 +N */
function followHTML(id, fresh) {
  if (taskUI(id).pinned !== false) return '<span class="follow-on">● 实时跟随</span>';
  return `<button type="button" class="link" data-follow="${id}">↓ 回到最新${fresh ? ` +${fresh}` : ''}</button>`;
}

/** 面板里所有按钮走一个事件委托，重绘后不用重新绑 */
async function onTasksClick(e) {
  const btn = e.target.closest('button');
  if (!btn) return;
  const d = btn.dataset;
  const rerender = () => renderTasks({ tasks: state.tasks });
  if (d.fold) {
    state.foldOpen.tasks = !state.foldOpen.tasks;
    return rerender();
  }
  if (d.copy) {
    return navigator.clipboard.writeText(d.copy).then(
      () => toast(`已复制：${d.copy}`),
      () => toast(`复制失败，请手动输入：${d.copy}`),
    );
  }
  const id = d.courts || d.logsToggle || d.filter || d.follow || d.cancel || d.cancelNo || d.cancelYes || d.order || d.remove;
  if (!id) return;
  const ui = taskUI(id);
  if (d.courts) ui.courtsOpen = !ui.courtsOpen;
  else if (d.logsToggle) ui.logsOpen = d.open !== '1';
  else if (d.filter) Object.assign(ui, { filter: d.value, pinned: true, seenAt: undefined });
  else if (d.follow) Object.assign(ui, { pinned: true, seenAt: undefined });
  else if (d.cancel) ui.confirmAt = Date.now();
  else if (d.cancelNo) ui.confirmAt = 0;
  else if (d.cancelYes || d.remove) {
    const strong = '确认已经到小程序「我的 → 场馆订单」核对过这一单了？\n\n移除后这条「结果未知」的提醒就没了。';
    if (d.strong && !window.confirm(strong)) return;
    ui.confirmAt = 0;
    btn.disabled = true;
    const action = d.cancelYes ? 'cancel' : 'remove';
    try {
      await api(`/api/task/${action}`, { method: 'POST', body: JSON.stringify({ id }) });
      if (action === 'cancel') toast('任务已取消');
    } catch (error) {
      toast(error.message);
    }
    return loadTasks();
  } else if (d.order) {
    const task = state.tasks.find((t) => t.id === id);
    if (!task?.orderId) return;
    btn.disabled = true;
    btn.textContent = '查询中…';
    const o = await queryOrder(task.orderId);
    if (o) showLiveStatus(o);
  }
  rerender();
}

/** 每秒：刷新倒计时和心跳；「确认取消」5 秒没点就复原 */
function tickTasks() {
  let expired = false;
  for (const task of state.tasks || []) {
    const ui = state.taskUI?.[task.id];
    if (ui?.confirmAt && Date.now() - ui.confirmAt >= CANCEL_CONFIRM_MS) {
      ui.confirmAt = 0;
      expired = true;
    }
    const el = document.querySelector(`[data-countdown="${task.id}"]`);
    if (el) el.innerHTML = liveHTML(task);
  }
  if (expired) renderTasks({ tasks: state.tasks });
}

/** 拉任务列表，顺带用服务端时钟校准本页时间；连不上服务时不弹 toast，面板顶上挂离线提示 */
async function loadTasks({ quiet = false } = {}) {
  try {
    const data = await api('/api/tasks');
    state.serverOffset = data.now - Date.now();
    state.tz = data.tzOffset;
    state.tasksFail = 0;
    state.tasksSyncedAt = data.now;
    renderOffline();
    renderTasks(data);
  } catch (error) {
    if (error.status) {
      if (!quiet) toast(error.message);
      return;
    }
    state.tasksFail = (state.tasksFail || 0) + 1;
    renderOffline();
  }
}

function renderOffline() {
  let el = $('tasks-offline');
  if (!state.tasksFail) {
    if (el) el.hidden = true;
    return;
  }
  if (!el) {
    el = document.createElement('div');
    el.id = 'tasks-offline';
    el.className = 'task-banner warn';
    $('tasks').before(el);
  }
  el.hidden = false;
  el.innerHTML = `⚠ 连不上本地服务 · 画面停在 ${state.tasksSyncedAt ? clockText(state.tasksSyncedAt) : '打开页面时'} <button type="button" class="small" data-retry="1">立即重试</button>`;
  el.querySelector('[data-retry]').onclick = () => pollTasks();
}

/** 刷新节奏：开售前 90 秒到开售后 15 秒、定时任务开抢中、有任务在建单时每秒一次，平时 5 秒；连不上时 5/10/15 秒退避 */
function taskPollDelay() {
  if (state.tasksFail) return Math.min(15_000, 5_000 * state.tasksFail);
  const now = nowMs();
  const urgent = (state.tasks || []).some(
    (t) =>
      t.creatingAt ||
      (t.mode !== 'watch' &&
        (t.status === 'running' || (t.status === 'waiting' && now >= t.releaseAt - 90_000 && now <= t.releaseAt + 15_000))),
  );
  return urgent ? 1_000 : 5_000;
}

/** 刷新链：同一时刻只留一条（重试、切回页面时会提前触发） */
async function pollTasks() {
  const gen = (state.taskGen = (state.taskGen || 0) + 1);
  clearTimeout(state.taskTimer);
  if (!document.hidden) await loadTasks({ quiet: true });
  if (gen === state.taskGen) state.taskTimer = setTimeout(pollTasks, taskPollDelay());
}

document.getElementById('tasks').addEventListener('click', onTasksClick);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) pollTasks();
});
