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
const tz = () => state.tz || state.config?.release?.tzOffset || '+08:00';
/** @param {string} date @param {string} time */
const epochAt = (date, time) => Date.parse(`${date}T${time}${tz()}`);
/** @param {unknown} s */
const esc = (s) =>
  String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c);
/** 每张卡片的界面状态（展开、滚动、确认中），不随 5 秒刷新重置 @param {string} id @returns {TaskUI} */
const taskUI = (id) => ((state.taskUI ||= {})[id] ||= {});

/** @param {number} ms */
function venueIso(ms) {
  const [hh, mm] = tz().replace(/[+-]/, '').split(':').map(Number);
  const sign = tz().startsWith('-') ? -1 : 1;
  return new Date(ms + sign * (hh * 60 + mm) * 60_000).toISOString().slice(0, 19);
}

/** 毫秒时刻按服务端时区写成 HH:MM:SS，withDate 时前面带 MM-DD @param {number} ms */
function clockText(ms, withDate = false) {
  const iso = venueIso(ms);
  return withDate ? `${iso.slice(5, 10)} ${iso.slice(11, 19)}` : iso.slice(11, 19);
}

/** 今天 07:00 / 明天 07:00 / 12-14 07:00 @param {number} ms */
function dayClock(ms) {
  /** @param {number} t */
  const day = (t) => venueIso(t).slice(0, 10);
  const label = day(ms) === day(nowMs()) ? '今天' : day(ms) === day(nowMs() + 86_400_000) ? '明天' : day(ms).slice(5);
  return `${label} ${hm(ms)}`;
}

/** @param {number} left */
function leftText(left) {
  const h = Math.floor(left / 3600000);
  const m = Math.floor((left % 3600000) / 60000);
  const sec = Math.floor((left % 60000) / 1000);
  return h > 0 ? `${h} 小时 ${m} 分` : m > 0 ? `${m} 分 ${sec} 秒` : `${sec} 秒`;
}

/** 时段紧凑写法：整点 14:00-16:00 → 14–16 @param {[string, string]} window */
const windowText = ([s, e]) =>
  s.endsWith(':00') && e.endsWith(':00') ? `${s.slice(0, 2)}–${e.slice(0, 2)}` : `${s}–${e}`;

/** @param {PageTask} t */
const isActiveTask = (t) => t.status === 'waiting' || t.status === 'running';

/** 当前 Tab 对应的任务：定时抢场看定时任务，捡漏看捡漏任务，立即抢场不展示任务 @param {PageTask[]} tasks @param {string} [mode] */
function tasksOfMode(tasks, mode = state.mode) {
  if (mode === 'watch') return tasks.filter((t) => t.mode === 'watch');
  if (mode === 'schedule') return tasks.filter((t) => t.mode !== 'watch');
  return [];
}

/** 在途标记写在发送前。任务结束仍无订单号时要核对，旧记录也可能只留下失败文案。 @param {PageTask} t */
function isUnknownTask(t) {
  if (isActiveTask(t)) return false;
  if (t.creatingAt && !t.orderId) return true;
  if (t.orderClosed || (t.orderId && ['PAID', 'CLOSED'].includes(state.orderLive.get(t.orderId)?.order.status ?? ''))) return false;
  return Boolean(t.paymentUnknown || (t.status === 'failed' && /结果未知|没拿到结果/.test(t.message || '')));
}

/** @param {PageTask} t */
const cancelUnconfirmed = (t) => t.status === 'failed' && !t.creatingAt && !t.orderId && /^取消未确认/.test(t.message ?? '');
/** @param {PageTask} t */
const needsAttention = (t) => cancelUnconfirmed(t) || isUnknownTask(t);

/** @param {PageTask['plan']} plan */
const isFlexPlan = (plan) => plan.zoneFirst === true && plan.courtsNeeded === 2 && plan.allowSingleFallback === true;
/** @param {PageTask} t */
const isSnipeTask = (t) => t.mode !== 'watch' && t.fast && t.confirm &&
  (t.plan.courtsNeeded === 1 || isFlexPlan(t.plan) || (t.plan.choices?.length ?? 0) > 0) &&
  t.releaseAt - t.createdAt >= 120_000;

/** @param {number} maxPrice @param {number} [maxCardPayment] @param {PageTask['plan']['choices']} [choices] */
function flexLimits(maxPrice, maxCardPayment, choices) {
  const totals = choices?.map(c => c.courts.length * (parseInt(c.window[1], 10) - parseInt(c.window[0], 10)));
  return [1, 2].filter(divisor => !totals || totals.includes(4 / divisor))
    .map(divisor => (totals ? `合计 ${4 / divisor} 小时，` : divisor === 1 ? '双场' : '单场') +
    '原价上限 ' + money(Math.floor(maxPrice / divisor)) +
    (maxCardPayment != null ? '，扣卡上限 ' + money(Math.floor(maxCardPayment / divisor)) : ''));
}

/** 已确认的付款不被旧页面的待支付缓存覆盖，仍以最新关闭或退款状态为准。 @param {PageTask} task */
function payState(task) {
  const live = task.orderId && state.orderLive?.get(task.orderId)?.order;
  if (task.orderClosed && !(live && isTerminalOrder(live))) return { closed: true, text: '已关闭或已退款' };
  if ((!live || live.status === 'UNPAID') && task.paymentUnknown === false && task.message?.startsWith('查单确认已支付'))
    return { paid: true, verified: true, text: task.message };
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

/** 订到的场和时段：轮询命中看「命中 …」日志，准点狙击看「狙击：」里最后一发（打中就停） @param {PageTask} task */
function bookedOf(task) {
  if (task.bookedWindow && task.bookedCourt) {
    return { window: task.bookedWindow.join('-'), courts: task.bookedCourt };
  }
  const logs = [...task.logs].reverse();
  const hit = logs.find((l) => l.text.startsWith('命中 '))?.text.match(/^命中 (\S+?)：(\S+?)，/);
  if (hit) return { window: hit[1], courts: hit[2] };
  const shots = logs.find((l) => l.text.startsWith('狙击：'))?.text;
  const courts = shots ? [...shots.matchAll(/#\d+ (\S+) 发/g)].map((m) => m[1]) : [];
  return { window: task.plan.windows.length === 1 ? task.plan.windows[0].join('-') : '时段待核对', courts: courts.at(-1) || '' };
}

/** 捡漏节奏：离最早时段开场 36 小时以外每 60 秒查一次，之后按任务间隔（同 domain.ts watchHotFrom），都带 ±30% 抖动 @param {PageTask} task */
function watchPace(task) {
  const hotFrom = Math.min(...task.plan.windows.map(([s]) => epochAt(task.date, s))) - 36 * 3600_000;
  const hot = nowMs() >= hotFrom;
  return { hot, hotFrom, base: hot ? task.intervalMs : Math.max(task.intervalMs, WATCH_SLOW_MS) };
}

/** 捡漏各时段：停在截止基准前 cutoffBeforeStartMs（基准同 util.ts watchAnchorMs：周六日取时段最后 1 小时的开场，工作日取时段开场），没设就停在开场；都不晚于 until @param {PageTask} task */
function watchWindows(task) {
  const now = nowMs();
  return task.plan.windows.map((w, i) => {
    const start = epochAt(task.date, w[0]);
    const anchor = task.cutoffFromLastHour ? Math.max(start, epochAt(task.date, w[1]) - 3600_000) : start;
    const stopAt = Math.min(anchor - (task.cutoffBeforeStartMs || 0), task.until || Infinity);
    return { rank: i + 1, w, stopAt, active: now < stopAt };
  });
}

/** 分层：p0 需立即核对 › p1 进行中 › p2 今日战果 › p3 已结束 @param {PageTask} task */
function sectionOf(task) {
  if (needsAttention(task)) return 'p0';
  if (isActiveTask(task)) return 'p1';
  if (task.status === 'success' && task.orderId) {
    if (unpaidDue(task) || nowMs() - (task.finishedAt || 0) < RECENT_MS) return 'p2';
  }
  return 'p3';
}

/**
 * 定时任务开售前的步骤（同 scheduler.ts）：准点狙击 T-5 分预检 → T-90 秒备单 → T-60 秒校时保活 → T-15 秒复核 → 开枪；
 * 普通定时任务 T-5 分预检 → T-5 秒预热连接 → 开抢。phase 是步骤进行中时徽标上的字
 * @param {PageTask} task
 */
function stepsOf(task) {
  const T = task.releaseAt;
  return isSnipeTask(task)
    ? [
        { at: T - 300_000, name: '预检', label: '预检登录态', rel: '-5m', phase: '预检登录态' },
        { at: T - 90_000, name: '备单', label: '自动备单', rel: '-90s', phase: '备单中' },
        { at: T - 60_000, name: '校时', label: '校时并保活', rel: '-60s', phase: '校时中' },
        { at: T - 15_000, name: '复核', label: '复核校时', rel: '-15s', phase: '保活待发' },
        { at: T, name: '开枪', label: '开枪', rel: hm(T), phase: '狙击中' },
      ]
    : [
        { at: T - 300_000, name: '预检', label: '预检登录态', rel: '-5m', phase: '预检登录态' },
        { at: T - 5_000, name: '预热', label: '预热连接', rel: '-5s', phase: '预热连接' },
        { at: T, name: '开抢', label: '开抢', rel: hm(T), phase: '抢场中' },
      ];
}

/** 开售前 5 分钟起（或已开抢）卡片切到临战样式：大读秒 + 步骤条 + 备单与校时数据 @param {PageTask} t */
const isNearRelease = (t) => t.mode !== 'watch' && isActiveTask(t) && (t.status === 'running' || nowMs() >= t.releaseAt - 300_000);

/** 最近一条以 prefix 开头的日志 @param {PageTask} task @param {RegExp} re */
const lastLog = (task, re) => [...task.logs].reverse().find((l) => re.test(l.text));

/**
 * 状态徽标和卡片色调（照设计稿）：tone 决定卡片底色和左边条，cls 是徽标配色，dot 是徽标里的呼吸点（fast / slow）
 * @param {PageTask} task
 */
function badgeOf(task) {
  const watch = task.mode === 'watch';
  const msg = task.message || '';
  if (cancelUnconfirmed(task)) return { text: '取消未确认', cls: 'danger-solid', tone: 'unknown' };
  if (isUnknownTask(task)) return { text: task.paymentUnknown ? '支付结果未知' : '⚠ 结果未知', cls: 'danger-solid', tone: 'unknown' };
  if (isActiveTask(task)) {
    if (task.creatingAt) return { text: watch ? '建单中' : '狙击中', cls: 'info', tone: 'hot', dot: 'fast' };
    if (watch) {
      if (task.status === 'waiting') return { text: '即将开始', cls: 'warn', tone: 'warn' };
      if (task.loginPaused) return { text: '❚❚ 登录态暂停', cls: 'warn', tone: 'paused' };
      const pace = watchPace(task);
      const sec = Math.round(pace.base / 1000);
      return pace.hot
        ? { text: `热轮询 · ~${sec}s`, cls: 'info', tone: 'hot', dot: 'fast' }
        : { text: `慢速 · ~${sec}s`, cls: 'info', tone: 'info', dot: 'slow' };
    }
    if (!isNearRelease(task)) return { text: '等待开售', cls: 'warn', tone: 'warn' };
    const step = stepsOf(task).filter((s) => s.at <= nowMs()).at(-1);
    const text = lastLog(task, /^狙击没中/) ? '轮询兜底' : step?.phase || '临近开售';
    return { text, cls: 'info', tone: 'hot', dot: 'fast' };
  }
  const done = sectionOf(task) === 'p3';
  if (task.status === 'success') {
    if (!task.orderId) return { text: /只探路/.test(msg) ? '探路命中' : '已有订单', cls: 'muted', tone: 'done' };
    const pay = payState(task);
    if (pay?.closed) return { text: pay.text, cls: 'muted', tone: 'done' };
    if (unpaidDue(task)) return { text: '已建单 · 待付款', cls: 'warn', tone: 'paused' };
    if (pay && !pay.paid) return { text: '付款已超时', cls: 'muted', tone: 'done' };
    return { text: watch ? '✓ 捡漏成功' : '✓ 抢场成功', cls: 'ok', tone: done ? 'done' : 'ok' };
  }
  if (task.status === 'cancelled') return { text: '已取消', cls: 'muted', tone: 'done' };
  if (/超过上限/.test(msg)) return { text: '超上限', cls: 'danger', tone: 'done' };
  if (watch) return { text: /没捡到/.test(msg) ? '截止未捡到' : '失败', cls: 'danger', tone: 'done' };
  return { text: /没凑够|没中|没抢到/.test(msg) ? '没抢到' : '失败', cls: 'danger', tone: 'done' };
}

/** @param {ReturnType<typeof badgeOf>} b */
const badgeHTML = (b) =>
  `<span class="tstatus ${b.cls}">${b.dot ? `<span class="pulse-dot${b.dot === 'slow' ? ' slow' : ''}"></span>` : ''}${b.text}</span>`;

/** 整分的写 06:55，带秒的写 06:58:30 @param {number} ms */
const hm = (ms) => (clockText(ms).endsWith(':00') ? clockText(ms).slice(0, 5) : clockText(ms));

/** 远期等开售：大号倒计时 + 下一步（再往后一步也写出来） @param {PageTask} task */
function waitHTML(task) {
  const now = nowMs();
  const [next, after] = stepsOf(task).filter((s) => s.at > now);
  const milestone = next
    ? `<div class="milestone-line"><span>下一步</span><b>${hm(next.at)} ${next.label}</b>${after ? `<span>→ ${hm(after.at)} ${after.label}</span>` : ''}</div>`
    : '';
  return `<div class="wait-hero"><span class="wait-cd">还有 ${leftText(Math.max(0, task.releaseAt - now))}</span><span class="wait-at">${dayClock(task.releaseAt)} 开售</span></div>${milestone}`;
}

/** 临战：读秒 + 步骤条 + 备单候选和预检、校时数据（都从日志里取） @param {PageTask} task */
function nearHTML(task) {
  const now = nowMs();
  const T = task.releaseAt;
  const left = Math.abs(T - now) / 1000;
  const mmss = `${String(Math.floor(left / 60)).padStart(2, '0')}:${String(Math.floor(left % 60)).padStart(2, '0')}`;
  const before = now < T;
  const how = isSnipeTask(task) ? '准点狙击' : task.fast ? '极速轮询' : '定时轮询';
  const head = `<div class="live-cd-row">
      <div class="live-cd-main"><span class="live-cd-num${before && left <= 15 ? ' imminent' : ''}">${before ? '' : '+'}${mmss}</span><span class="live-cd-label">${before ? `距 ${clockText(T)} 开售` : '开售后'}</span></div>
      <span class="meta-tag accent">${how} · ${task.confirm ? '自动建单' : '只探路'}</span>
    </div>`;
  const steps = stepsOf(task);
  const stepper = `<div class="stepper">${steps
    .map((s, i) => {
      const st = now >= (steps[i + 1]?.at ?? Infinity) ? 'done' : now >= s.at ? 'active' : '';
      return `<div class="step ${st}"><span class="step-node">${st === 'done' ? '✓' : i + 1}</span><span class="step-name">${s.name}</span><span class="step-time">${s.rel}</span></div>`;
    })
    .join('')}</div>`;

  const kv = [];
  const pre = lastLog(task, /^预检(通过|失败)/)?.text;
  const preMs = pre?.match(/（(\d+)ms）/)?.[1];
  kv.push(`预检 ${pre ? (pre.startsWith('预检通过') ? `<b class="ok">OK${preMs ? ` ${preMs}ms` : ''}</b>` : `<b class="warn">${esc(pre.replace(/^预检失败：/, '').split('；')[0])}</b>`) : `<b>${hm(T - 300_000)}</b>`}`);
  if (isSnipeTask(task)) {
    const cal = lastLog(task, /^(复核)?校时：/)?.text.match(/服务器比本机(快|慢) (\d+)ms，最短往返 (\d+)ms/);
    kv.push(`校时 ${cal ? `<b class="info">${cal[1]} ${cal[2]}ms · RTT ${cal[3]}ms</b>` : `<b>${hm(T - 60_000)}</b>`}`);
    const first = lastLog(task, /^第一发定在/)?.text.match(/预计(.+?) 到达/)?.[1];
    if (first) kv.push(`第一发 <b class="info">${esc(first)} 到</b>`);
  } else {
    const warm = lastLog(task, /^连接预热/)?.text;
    if (warm) kv.push(`预热 <b class="${warm.startsWith('连接预热完成') ? 'ok' : 'warn'}">${esc(warm.replace(/^连接预热/, ''))}</b>`);
  }
  const next = steps.find((s) => s.at > now);
  if (next) kv.push(`下步 <b>${hm(next.at)} ${next.label}</b>`);

  let cand = '';
  if (isSnipeTask(task)) {
    const arm = lastLog(task, /^(备单：|开售前备单失败|开售前没有能抢的候选)/)?.text;
    const chips = arm?.startsWith('备单：')
      ? arm
          .slice(3)
          .split(/\s*›\s*/)
          .slice(0, task.plan.choices && !taskUI(task.id).courtsOpen ? 5 : undefined)
          .map((c, i) => {
            const m = c.match(/^(\S+?)（(?:卡后 |原价 )?(¥[\d.,]+)）/);
            return `<span class="cand-chip"><b class="rk">${'①②③④⑤⑥⑦⑧'[i] || i + 1}</b>${esc(m ? m[1] : c)}${m ? ` <span class="pr">${m[2]}</span>` : ''}</span>`;
          })
          .join('')
      : `<span class="tele-label">${arm ? esc(arm) : `${hm(T - 90_000)} 按顺位准备符合条件的场次`}</span>`;
    cand = `<div class="tele-row"><span class="tele-label">备单候选</span><div class="cand-list">${chips}</div></div>`;
  }
  return `${head}${stepper}<div class="telemetry-box">${cand}<div class="tele-kv">${kv.map((x) => `<span>${x}</span>`).join('')}</div></div>`;
}

/** 捡漏：心跳带（已查几次、上次多久前、下次大约几秒、节奏、距截止），登录态暂停时换成修复指引 @param {PageTask} task */
function watchLiveHTML(task) {
  const now = nowMs();
  const untilText = `距截止 ${leftText(Math.max(0, (task.until || 0) - now))}`;
  if (task.creatingAt) {
    return '<div class="milestone-line"><b>命中空场，正在处理订单…</b><span>这时不能取消</span></div>';
  }
  if (task.loginPaused) {
    return `<div class="pause-box">
        <div class="pause-lead">登录态失效，已暂停轮询；重新导入后自动恢复</div>
        <div class="cmd-bar"><code>npm run token</code><button type="button" class="small" data-copy="npm run token">复制命令</button></div>
        <div class="pause-sub">服务端每 30 秒自动检测一次 · ${untilText}</div>
      </div>`;
  }
  const pace = watchPace(task);
  const sec = Math.round(pace.base / 1000);
  const sub = pace.hot
    ? `<span>每 ${sec}s ±30% 抖动巡检</span>`
    : `<span class="accent-note">${dayClock(pace.hotFrom)} 起自动提速至 ${Math.round(task.intervalMs / 1000)}s</span>`;
  const last = task.polls?.at(-1);
  const ago = last ? Math.max(0, now - last.at) : 0;
  const stale = last && ago > pace.base * 1.3 + 10_000;
  const next = last ? Math.round((last.at + pace.base - now) / 1000) : 0;
  const ms = last?.text.match(/(\d+)ms$/)?.[1];
  const right = !last
    ? '<span class="next">等待第一次查询…</span>'
    : `<span>上次 <b>${Math.round(ago / 1000)}</b>s 前${ms ? ` · ${ms}ms` : ''}</span>${
        stale ? '<span class="next">⚠ 好久没有新查询</span>' : `<span class="next">${next > 0 ? `下次 ~${next}s` : '即将查询'}</span>`
      }`;
  return `<div class="hb-strip${stale ? ' stale' : ''}">
      <div class="hb-top"><span class="hb-left"><span class="pulse-dot${pace.hot ? '' : ' slow'}"></span>已查 ${task.attempts || 0} 次</span><span class="hb-right">${right}</span></div>
      <div class="hb-sub">${sub}<span>${untilText}</span></div>
      <div class="hb-bar"><div class="hb-bar-fill" style="width:${last ? Math.min(100, (ago / pace.base) * 100).toFixed(0) : 0}%"></div></div>
    </div>`;
}

/** 卡片里每秒刷新的那块 @param {PageTask} task */
function liveHTML(task) {
  if (!isActiveTask(task)) return '';
  if (task.mode === 'watch') return task.status === 'running' ? watchLiveHTML(task) : '';
  return isNearRelease(task) ? nearHTML(task) : waitHTML(task);
}

/** 捡漏各时段：[1] 14–16 › [2] 10–12 已停，悬停看盯到几点 @param {PageTask} task */
function windowsHTML(task) {
  const wins = watchWindows(task);
  const live = wins.filter((w) => w.active);
  const chips = wins
    .map((w) => {
      const title = `优先级 ${w.rank} · ${w.active ? '盯到' : '已停于'} ${clockText(w.stopAt, true).slice(0, 11)}`;
      return `<span class="wchip${w.active ? '' : ' stopped'}" title="${title}"><b class="w-rk">${w.rank}</b><span class="w-time">${windowText(w.w)}</span>${w.active ? '' : '<span class="w-stop">已停</span>'}</span>`;
    })
    .join('<span class="w-sep">›</span>');
  const latest = live.length ? ` · 最晚盯到 ${dayClock(Math.max(...live.map((w) => w.stopAt)))}` : '';
  const buffer = Math.round(((task.cutoffBeforeStartMs ?? 0) - 24 * 3600_000) / 60_000);
  const why = task.cutoffBeforeStartMs
    ? ` · 各自停在${task.cutoffFromLastHour ? '最后 1 小时的' : ''}全额退款线${buffer > 0 ? `前 ${buffer} 分` : ''}`
    : '';
  return `<div class="win-chips-wrap"><div class="win-chips">${chips}</div><div class="w-sub">${live.length}/${wins.length} 时段在盯${why}${latest}</div></div>`;
}

/** 场地顺位 + 标签（抢法、是否真下单、价格上限） @param {PageTask} task */
function metaHTML(task) {
  const { choices, courts } = task.plan;
  const open = taskUI(task.id).courtsOpen;
  const limit = choices ? 5 : 4;
  const count = (choices ?? courts).length;
  const end = open ? count : limit;
  const more = count > limit
    ? `<button type="button" class="courts-more-btn" data-courts="${task.id}">${open ? '收起 ▴' : `+${count - limit} ${choices ? '组' : ''} ▾`}</button>`
    : '';
  const order = choices
    ? choices.slice(0, end).map(({ courts, window }, i) => {
        const label = courts.length === 1 && parseInt(window[1], 10) - parseInt(window[0], 10) === 4 ? ' 连订 ' : ' ';
        return `<span class="meta-tag">${i + 1}. ${esc(courts.join('+') + label + window.join('–'))}</span>`;
      }).join('')
    : `<span class="courts-text">${courts.slice(0, end).join(' › ')}</span>`;
  const tags = [];
  // 临战样式的读秒行里已经写了抢法和是否建单
  if (!isNearRelease(task)) {
    if (task.mode !== 'watch') tags.push(`<span class="meta-tag accent">${isSnipeTask(task) ? '准点狙击' : task.fast ? '极速轮询' : '定时轮询'}</span>`);
    tags.push(task.confirm ? '<span class="meta-tag">自动建单</span>' : '<span class="meta-tag dry">只探路 · 不下单</span>');
  }
  if (!choices && task.plan.zoneFirst) tags.push('<span class="meta-tag">先 B 区再 A 区</span>');
  const flex = isFlexPlan(task.plan);
  if (flex || choices) {
    if (!choices) tags.push('<span class="meta-tag">2 块优先，1 块兜底</span>');
    const bounds = flexLimits(task.maxPrice, task.confirm && task.cardPay ? task.maxCardPayment : undefined, choices);
    if (choices && bounds.length > 1) tags.push('<span class="meta-tag">含两小时单场兜底</span>');
    for (const text of bounds) {
      tags.push(`<span class="meta-tag">${text}</span>`);
    }
  } else {
    tags.push(`<span class="meta-tag">原价上限 ${money(task.maxPrice)}</span>`);
  }
  if (task.confirm && task.cardPay) {
    if (!flex && !choices) tags.push(`<span class="meta-tag">自动扣卡 ≤ ${money(task.maxCardPayment)}</span>`);
    else tags.push('<span class="meta-tag">自动扣卡</span>');
    tags.push(`<span class="meta-tag">${task.allowFullPrice ? '可按原价建待付单' : '仅合格卡价'}</span>`);
  } else if (task.confirm && task.cardPay === false) {
    tags.push('<span class="meta-tag">手动付款</span>');
  }
  return `<div class="meta-strip"><div class="courts-inline"><span>${choices || isNearRelease(task) ? '顺位' : '场地'}</span>${order}${more}</div>${tags.join('')}</div>`;
}

/** 「狙击：#1 B6 发 T-163ms 到 T-150ms 回 T+20ms 结果；#2 …」拆成每一发（snipe.ts shotsText 的格式） @param {PageTask} task */
function shotsOf(task) {
  const text = lastLog(task, /^狙击：/)?.text.slice(3);
  if (!text) return [];
  return text
    .split('；')
    .map((s) => {
      const m = s.match(/^#(\d+) (\S+) 发 T([+-]\d+)ms(?: 到 T([+-]\d+)ms)? 回 T([+-]\d+)ms ?(.*)$/);
      return m && { n: Number(m[1]), court: m[2], at: m[4] ? Number(m[4]) : undefined, result: m[6] };
    })
    .filter(s => s !== null);
}

/** @param {number | undefined} ms */
const offsetText = (ms) => ms == null ? '未知' : `${ms >= 0 ? '+' : ''}${ms}ms`;

/** 狙击弹道表：每一发的到达时刻、场地、结果 @param {PageTask} task */
function shotsHTML(task) {
  const shots = shotsOf(task);
  if (!shots.length) return '';
  const unknown = isUnknownTask(task);
  const hit = shots.find((s) => s.result === 'SUCCESS');
  const rows = shots
    .map((s, i) => {
      const next = shots[i + 1];
      const cls =
        s.result === 'SUCCESS' ? 'hit' : unknown && !next ? 'unknown' : /INVENTORY_NONE/.test(s.result) ? 'taken' : '';
      const res = { hit: '✓ 命中建单', unknown: `? ${s.result}（结果未知）`, taken: '已被订 · 换候选', '': s.result }[cls];
      return `<div class="shot-row ${cls}" title="${esc(s.result)}"><span>#${s.n}</span><span>${offsetText(s.at)}</span><span class="shot-court">${esc(s.court)}</span><span class="shot-res">${esc(res)}</span></div>`;
    })
    .join('');
  return `<div class="shots-table"><div class="shots-title">狙击弹道（共 ${shots.length} 发${hit ? ` · 命中 ${esc(hit.court)}` : ''}）</div>${rows}</div>`;
}

/** 结果未知：红色警示盒，说清哪一发没拿到回执、为什么、去哪核对 @param {PageTask} task */
function unknownHTML(task) {
  if (cancelUnconfirmed(task)) return `<div class="unknown-box"><div class="unknown-desc">${esc(task.message)}</div></div>`;
  if (task.paymentUnknown) {
    const b = bookedOf(task);
    return `<div class="unknown-box"><div class="unknown-lead">${esc(b.courts)} 场 · ${esc(b.window.replace('-', '–'))}</div><div class="unknown-desc">已建单，请先核对原订单，切勿重复建单或付款。</div></div>`;
  }
  const why = task.message?.match(/（(.+?)）/)?.[1];
  const last = shotsOf(task).at(-1);
  const what = last
    ? `第 ${last.n} 发（${esc(last.court)}，到达偏移 ${offsetText(last.at)}）发出后没拿到回执`
    : '未能确认建单结果';
  return `<div class="unknown-box"><div class="unknown-lead">可能已下单成功 · 核对前切勿重复建单</div><div class="unknown-desc">${what}${why ? `（${esc(why)}）` : ''}。请立即到小程序「我的 → 场馆订单」核对。</div></div>`;
}

/** 战果盒：订到的场和时段、价格、付款情况、单号尾号、怎么抢到的 @param {PageTask} task */
function winHTML(task) {
  const b = bookedOf(task);
  const pay = payState(task);
  let payLine;
  if (pay?.live) {
    const st = liveStatus(pay.live);
    const detail = orderDetail(pay.live);
    payLine = `<span class="${st.tone === 'ok' ? 'win-pay-ok' : 'win-pay-muted'}">${st.text}${detail.length ? ` · ${detail.join(' · ')}` : ''}</span>`;
  } else if (pay?.closed) {
    payLine = `<span class="win-pay-muted">${pay.text}</span>`;
  } else if (pay?.verified) {
    payLine = `<span class="win-pay-ok">${esc(pay.text)}</span>`;
  } else if (pay?.paid) {
    const balance = pay.text.match(/余额 (¥[\d,.]+)/)?.[1];
    payLine = `<span class="win-pay-ok"><span class="pulse-dot ok" style="animation:none"></span>储值卡已自动付款${balance ? ` · 余额 ${balance}` : ''}</span>`;
  } else if (pay?.deadline && unpaidDue(task)) {
    payLine = `<span class="win-pay-due">● 待付款：${hm(pay.deadline)} 前到小程序支付，还剩 ${leftText(pay.deadline - nowMs())}</span>`;
  } else {
    payLine = `<span class="win-pay-muted">${pay ? '付款截止已过，没付的单会自动取消' : '付款情况不明'}，点「查订单」确认</span>`;
  }
  const hit = shotsOf(task).find((s) => s.result === 'SUCCESS');
  const nth = lastLog(task, /^命中 /)?.text.match(/（第 (\d+) 次）/)?.[1];
  const how = hit ? `第 ${hit.n} 发狙击命中（到达偏移 ${offsetText(hit.at)}）· ` : nth ? `第 ${nth} 次查询命中 · ` : '';
  const cardFail = pay?.text?.match(/^储值卡支付失败（(.+?)）/)?.[1];
  const recap = `${how}${task.finishedAt ? `${clockText(task.finishedAt)} 完成` : ''}${cardFail ? ` · 卡付失败：${esc(cardFail)}` : ''}`;
  return `<div class="win-box">
      <div class="win-top"><span class="win-slot">${esc(b.courts || '场地见订单')} 场 · ${esc(b.window.replace('-', '–'))}</span><span class="win-price">${task.price != null ? money(task.price) : ''}</span></div>
      <div class="win-pay">${payLine}<span class="win-order-id" title="订单号 ${esc(task.orderId)}">单号 …${esc(task.orderId?.slice(-6))}</span></div>
      ${recap ? `<div class="win-recap">${recap}</div>` : ''}
    </div>`;
}

/** 已结束（折叠区里）的一句话：结束原因 + 结束时刻 @param {PageTask} task */
function doneSummaryHTML(task) {
  const what = task.message || (task.status === 'cancelled' ? '手动取消' : '');
  const end = task.finishedAt ? `${dayClock(task.finishedAt)} 结束` : '';
  return `<div class="done-summary">${[esc(what), end].filter(Boolean).join(' · ')}</div>`;
}

/** 日志默认展开：只有正在轮询的捡漏（暂停时收起）；其余点了才展开 @param {PageTask} task */
const isLogsOpen = (task) => taskUI(task.id).logsOpen ?? (task.mode === 'watch' && task.status === 'running' && !task.loginPaused);

/** 事件日志的颜色：出错红、要留意黄、好消息绿 @param {string} text */
function eventCls(text) {
  if (/结果未知|没拿到结果|失败|超过上限/.test(text)) return 'event-danger';
  if (/登录态|暂停|重试|没中|没有能抢|没捡到/.test(text)) return 'event-warn';
  if (/^(命中|建单|已用储值卡|预检通过|连接预热完成)/.test(text)) return 'event-ok';
  return 'event';
}

/** 跟随提示：● 实时跟随 / ↓ 回到最新 +N @param {string} id @param {number} fresh */
function followHTML(id, fresh) {
  if (taskUI(id).pinned !== false) return '<span class="follow-ind" data-follow-box="1">● 实时跟随</span>';
  return `<span class="follow-ind pinned-off" data-follow-box="1" data-follow="${id}">↓ 回到最新${fresh ? ` +${fresh}` : ''}</span>`;
}

/** 执行日志：事件和捡漏查询流水按时间合并；可只看事件；停在底部时跟着最新一行走，往上翻了就停住 @param {PageTask} task */
function logsHTML(task) {
  if (!isLogsOpen(task)) return '';
  const ui = taskUI(task.id);
  const watch = task.mode === 'watch';
  const active = isActiveTask(task);
  const polls = ui.filter === 'events' ? [] : (task.polls || []).map((p) => ({ ...p, poll: true }));
  const lines = [...task.logs, ...polls].sort((a, b) => a.at - b.at);
  const rows = lines
    .map((l) => {
      const ts = `<span class="log-ts">${clockText(l.at)}</span>`;
      if (!('poll' in l && l.poll)) return `<div class="log-row ${eventCls(l.text)}">${ts}<span class="log-msg">${esc(l.text)}</span></div>`;
      const m = l.text.match(/^第 (\d+) 次查询 · (\d+)ms$/);
      if (!m) return `<div class="log-row poll">${ts}<span class="log-msg">${esc(l.text)}</span></div>`;
      return `<div class="log-row poll">${ts}<span class="log-seq">#${m[1]}</span><span class="log-ms${Number(m[2]) > 1000 ? ' slow' : ''}">${m[2]}ms</span></div>`;
    })
    .join('');
  let toolbar = '';
  if (watch && active) {
    /** @param {'all' | 'events'} value @param {string} label */
    const seg = (value, label) =>
      `<button type="button" class="${(ui.filter || 'all') === value ? 'active' : ''}" data-filter="${task.id}" data-value="${value}">${label}</button>`;
    const fresh = ui.pinned === false ? lines.filter((l) => l.at > (ui.seenAt || 0)).length : 0;
    toolbar = `<div class="log-toolbar"><div class="log-filter">${seg('all', '全部')}${seg('events', '仅事件')}</div>${followHTML(task.id, fresh)}</div>`;
  }
  const size = watch && active ? (watchPace(task).hot ? '' : ' compact') : shotsOf(task).length ? ' tall' : '';
  return `<div class="log-shell">${toolbar}<div class="log-body${size}" data-logs="${task.id}" data-last="${lines.at(-1)?.at || 0}">${shotsHTML(task)}${rows || '<div class="log-row"><span class="log-msg">（暂无日志）</span></div>'}</div></div>`;
}

/** 底栏：左边展开日志，右边操作。取消要再点一次「确认取消」（5 秒不点复原），建单中锁住；结果未知的移除前要强确认 @param {PageTask} task */
function footHTML(task) {
  const ui = taskUI(task.id);
  const active = isActiveTask(task);
  const open = isLogsOpen(task);
  const live = task.mode === 'watch' && active;
  const name = live ? '实时日志' : shotsOf(task).length ? '狙击弹道 & 日志' : `日志 (${task.logs.length})`;
  const label = open ? `收起${live ? '实时日志' : '日志'} ▴` : `${live ? '展开' : ''}${name} ▾`;
  const right = [];
  const retry = cancelUnconfirmed(task);
  if (active || retry) {
    if (task.creatingAt) right.push('<span class="lock-tag">🔒 建单中，不能取消</span>');
    else if (ui.confirmAt && Date.now() - ui.confirmAt < CANCEL_CONFIRM_MS) {
      right.push(`<span class="confirm-inline"><button type="button" class="small danger-solid" data-cancel-yes="${task.id}">确认取消</button><button type="button" class="small ghost" data-cancel-no="${task.id}">算了</button></span>`);
    } else right.push(`<button type="button" class="small ghost" data-cancel="${task.id}">${retry ? '重试取消' : '取消'}</button>`);
  }
  if (task.orderId) right.push(`<button type="button" class="small ghost" data-order="${task.id}">查订单</button>`);
  if (!active && !retry) {
    right.push(isUnknownTask(task)
      ? `<button type="button" class="small danger" data-remove="${task.id}" data-strong="1">已核对，移除</button>`
      : `<button type="button" class="small ghost" data-remove="${task.id}">移除</button>`);
  }
  return `<div class="tcard-foot"><div class="foot-left"><button type="button" class="link-btn" data-logs-toggle="${task.id}" data-open="${open ? 1 : 0}">${label}</button></div><div class="foot-right">${right.join('')}</div></div>`;
}

/** @param {PageTask} task */
function cardHTML(task) {
  const watch = task.mode === 'watch';
  const active = isActiveTask(task);
  const sec = sectionOf(task);
  const wins = (task.bookedWindow ? [task.bookedWindow] : task.plan.windows).map(([s, e]) => `${s}–${e}`).join(' › ');
  // 进行中的捡漏把时段画成小方块，标题只写日期；其余都把时段写进标题
  const hideWindows = (watch && active) || (task.plan.choices && !task.bookedWindow);
  const title = `${task.date.slice(5)} ${weekday(task.date)}${hideWindows ? '' : ` ${wins}`}`;
  let quantity = `${task.plan.courtsNeeded} 块`;
  if (task.plan.choices || isFlexPlan(task.plan)) {
    quantity = task.plan.choices ? '按指定顺序，只订一组' : '2 块优先，1 块兜底';
    if (task.orderId && task.bookedCourt) quantity = `已订 ${task.bookedCourt.split('/').length} 块`;
  }
  const parts = [
    `<div class="tcard-head"><div class="tcard-title">${title} <span class="qty">· ${quantity}</span></div>${badgeHTML(badgeOf(task))}</div>`,
  ];
  if (sec === 'p0') parts.push(unknownHTML(task));
  if (watch && active) parts.push(windowsHTML(task));
  if (active) parts.push(`<div class="task-live" data-countdown="${task.id}">${liveHTML(task)}</div>`);
  if (task.status === 'success' && task.orderId && sec === 'p2') parts.push(winHTML(task));
  else if (!active && sec !== 'p0') parts.push(doneSummaryHTML(task));
  if (active || (sec === 'p0' && !task.orderId)) parts.push(metaHTML(task));
  parts.push(logsHTML(task), footHTML(task));
  return `<article class="tcard tone-${badgeOf(task).tone}" data-task="${task.id}">${parts.join('')}</article>`;
}

/** 进行中的排序：定时任务按开售先后；捡漏按 建单中 › 登录态暂停 › 热轮询 › 慢速，再按截止先后 @param {PageTask} t */
function activeOrder(t) {
  if (t.mode !== 'watch') return [0, t.releaseAt];
  const bucket = t.creatingAt ? 0 : t.loginPaused ? 1 : watchPace(t).hot ? 2 : 3;
  return [bucket, t.until || 0];
}

/** 分组眉标：标题 + 个数 */
const SECTION_TITLE = { p0: '需立即核对（不会自动折叠）', p2: '今日战果（12 小时内保留可见）' };

/**
 * 把新 HTML 打到现有 DOM 上：结构相同的节点原地改文字和属性，结构变了才替换。
 * 这样每秒、每 5 秒刷新时呼吸点动画不会重启，日志框也不会跳回顶部
 * @param {ChildNode} cur @param {ChildNode} next
 */
function patchNode(cur, next) {
  if (cur.nodeType !== next.nodeType || cur.nodeName !== next.nodeName) return cur.replaceWith(next);
  if (cur.nodeType === Node.TEXT_NODE) {
    if (cur.nodeValue !== next.nodeValue) cur.nodeValue = next.nodeValue;
    return;
  }
  if (!(cur instanceof Element && next instanceof Element)) return;
  for (const a of [...cur.attributes]) if (!next.hasAttribute(a.name)) cur.removeAttribute(a.name);
  for (const a of [...next.attributes]) if (cur.getAttribute(a.name) !== a.value) cur.setAttribute(a.name, a.value);
  patchChildren(cur, next);
}

/** @param {ParentNode} cur @param {ParentNode} next */
function patchChildren(cur, next) {
  const a = [...cur.childNodes];
  const b = [...next.childNodes];
  if (a.length !== b.length) return cur.replaceChildren(...b);
  a.forEach((node, i) => patchNode(node, b[i]));
}

/** @param {Element} el @param {string} html */
function patchHTML(el, html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  patchChildren(el, tpl.content);
}

/** @param {Pick<TaskList, 'tasks'>} data */
function renderTasks(data) {
  state.tasks = data.tasks;
  // Tab 上标出进行中的任务数；有结果未知的标红（没有进行中的就显示「!」）
  document.querySelectorAll('[data-mode-set]').forEach((btn) => {
    if (!(btn instanceof HTMLElement)) return;
    const mine = tasksOfMode(data.tasks, btn.dataset.modeSet);
    const active = mine.filter(isActiveTask).length;
    const alert = mine.some(needsAttention);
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

  // 标题旁的计数：进行中几个；有结果未知标红，有登录态暂停或待付款标黄
  const activeN = tasks.filter(isActiveTask).length;
  const alert = tasks.some(needsAttention);
  const warn = tasks.some((t) => (isActiveTask(t) && t.loginPaused) || unpaidDue(t));
  const count = $('tasks-count');
  count.hidden = !activeN && !alert;
  count.textContent = alert ? `${activeN} · !` : String(activeN);
  count.className = `panel-count${alert ? ' has-alert' : warn ? ' has-warn' : ''}`;

  const clearable = tasks.filter(canClear);
  const clearBtn = $('tasks-clear-done');
  clearBtn.hidden = clearable.length === 0;
  clearBtn.textContent = `清理已结束 (${clearable.length})`;
  if (!tasks.length) {
    patchHTML(box, `<div class="hint">还没有${watchMode ? '捡漏' : '定时'}任务，填好上面的参数即可挂上。</div>`);
    return;
  }

  /** @type {Record<ReturnType<typeof sectionOf>, PageTask[]>} */
  const groups = { p0: [], p1: [], p2: [], p3: [] };
  for (const t of tasks) groups[sectionOf(t)].push(t);
  /** @param {PageTask} a @param {PageTask} b */
  const byFinish = (a, b) => (b.finishedAt || 0) - (a.finishedAt || 0);
  groups.p0.sort(byFinish);
  groups.p1.sort((a, b) => {
    const [x, y] = [activeOrder(a), activeOrder(b)];
    return x[0] - y[0] || x[1] - y[1];
  });
  groups.p2.sort((a, b) => Number(unpaidDue(b)) - Number(unpaidDue(a)) || byFinish(a, b));
  groups.p3.sort(byFinish);

  const titles = { ...SECTION_TITLE, p1: watchMode ? '进行中' : '进行中 · 按开售时间从近到远' };
  const html = /** @type {const} */ (['p0', 'p1', 'p2'])
    .filter((k) => groups[k].length)
    .map(
      (k) =>
        `<div class="section-eyebrow${k === 'p0' ? ' danger' : ''}"><span>${titles[k]}</span><span>${groups[k].length} 个</span></div>${groups[k].map(cardHTML).join('')}`,
    );
  // 已结束的默认折叠成一行摘要，展开后排在最后
  if (groups.p3.length) {
    /** @type {Record<string, number>} */
    const counts = {};
    for (const t of groups.p3) counts[badgeOf(t).text] = (counts[badgeOf(t).text] || 0) + 1;
    const open = state.foldOpen.tasks;
    const summary = Object.entries(counts).map(([s, n]) => `${s} ${n}`).join(' · ');
    html.push(`<div class="done-drawer">
        <button type="button" class="done-toggle" data-fold="1" aria-expanded="${open}"><span><span class="caret">${open ? '▾' : '▸'}</span>已结束任务 (${groups.p3.length}) — ${summary}</span><span>${open ? '收起' : '展开'}</span></button>
        ${open ? `<div class="done-list">${groups.p3.map(cardHTML).join('')}</div>` : ''}
      </div>`);
  }
  patchHTML(box, html.join(''));

  // 跟随中的日志框滚到最底；往上翻过的不动
  box.querySelectorAll('[data-logs]').forEach((el) => {
    if (el instanceof HTMLElement && el.dataset.logs && taskUI(el.dataset.logs).pinned !== false) el.scrollTop = el.scrollHeight;
  });
}

/** 已建单、没付款、付款截止还没过 @param {PageTask} t */
function unpaidDue(t) {
  const pay = t.status === 'success' && t.orderId ? payState(t) : null;
  return Boolean(pay && !pay.paid && !pay.closed && pay.deadline != null && pay.deadline > nowMs());
}

/** 「清理已结束」只清能放心清的：结果未知的、待付款还没过截止的都留着 @param {PageTask} t */
const canClear = (t) => !isActiveTask(t) && !needsAttention(t) && !unpaidDue(t);

async function clearFinishedTasks() {
  const list = tasksOfMode(state.tasks || []).filter(canClear);
  if (!list.length) return;
  try {
    await Promise.all(list.map((t) => api('/api/task/remove', { method: 'POST', body: JSON.stringify({ id: t.id }) })));
    toast(`已清理 ${list.length} 条已结束任务`);
  } catch (error) {
    toast(error instanceof Error ? error.message : '清理失败，请核对任务列表。');
  }
  await loadTasks();
}

/** 日志框滚动（在面板上按捕获阶段统一监听）：滚到底就跟随最新；往上翻就停住，记下看到了哪一行 @param {Event} e */
function onLogScroll(e) {
  const el = e.target;
  if (!(el instanceof HTMLElement) || !el.dataset.logs) return;
  const ui = taskUI(el.dataset.logs);
  const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 6;
  if (atBottom === (ui.pinned !== false)) return;
  ui.pinned = atBottom;
  ui.seenAt = atBottom ? undefined : Number(el.dataset.last);
  const follow = el.closest('.tcard')?.querySelector('[data-follow-box]');
  if (follow) follow.outerHTML = followHTML(el.dataset.logs, 0);
}

/** 面板里所有按钮走一个事件委托，重绘后不用重新绑 @param {Event} e */
async function onTasksClick(e) {
  const target = /** @type {Element | null} */ (e.target);
  const btn = /** @type {HTMLButtonElement | null} */ (target?.closest('button, [data-follow]'));
  if (!btn) return;
  const d = btn.dataset;
  const rerender = () => renderTasks({ tasks: state.tasks ?? [] });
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
    try {
      if (d.cancelYes) {
        const result = await api('/api/task/cancel', { method: 'POST', body: JSON.stringify({ id }) });
        const confirmed = result?.task?.id === id && result.task.status === 'cancelled';
        toast(confirmed ? '任务已取消' : '取消未确认，请刷新任务列表核对。');
      } else {
        // verified 只在用户点过「已核对，移除」并确认后才带上，服务端按任务当前状态判断是否需要。
        await api('/api/task/remove', { method: 'POST', body: JSON.stringify(d.strong ? { id, verified: true } : { id }) });
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : '请刷新任务列表核对处理结果。');
    }
    return loadTasks();
  } else if (d.order) {
    const task = state.tasks?.find((t) => t.id === id);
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
    if (el) patchHTML(el, liveHTML(task));
  }
  if (expired && state.tasks) renderTasks({ tasks: state.tasks });
}

/** 拉任务列表，顺带用服务端时钟校准本页时间；连不上服务时不弹 toast，面板顶上挂离线提示 */
async function loadTasks({ quiet = false } = {}) {
  const seq = ++state.tasksSeq;
  try {
    const data = await api('/api/tasks');
    if (seq !== state.tasksSeq) return;
    state.serverOffset = data.now - Date.now();
    state.tz = data.tzOffset;
    state.tasksFail = 0;
    state.tasksSyncedAt = data.now;
    renderOffline();
    renderTasks(data);
  } catch (error) {
    if (seq !== state.tasksSeq) return;
    if (error instanceof Error && 'status' in error && error.status) {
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
    el.className = 'offline-banner';
    $('tasks').before(el);
  }
  el.hidden = false;
  el.innerHTML = `<span>⚠ 无法连接本地服务 · 画面停留在 ${state.tasksSyncedAt ? clockText(state.tasksSyncedAt) : '打开页面时'}</span><button type="button" class="small" data-retry="1">立即重试</button>`;
  el.querySelector('[data-retry]')?.addEventListener('click', () => pollTasks());
}

/** 刷新节奏：开售前 90 秒到开售后 15 秒、定时任务开抢中、有任务在建单时每秒一次，平时 5 秒；连不上时 5/10/15 秒退避 */
function taskPollDelay() {
  if (state.tasksFail) return Math.min(15_000, 5_000 * state.tasksFail);
  const now = nowMs();
  const urgent = (state.tasks || []).some(
    (t) =>
      (isActiveTask(t) && t.creatingAt) ||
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

document.getElementById('tasks')?.addEventListener('click', onTasksClick);
document.getElementById('tasks')?.addEventListener('scroll', onLogScroll, true);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) pollTasks();
});
