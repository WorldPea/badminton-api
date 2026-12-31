(() => {
  'use strict';

  const OUTCOME_META = {
    ok: { label: '正常返回', tone: 'ok' },
    invalid_input: { label: '输入无效', tone: 'warn' },
    unavailable: { label: '模型不可用', tone: 'danger' },
    bad_reply: { label: '回复不合格', tone: 'warn' },
    timeout: { label: '超时', tone: 'danger' },
    tool_error: { label: '工具错误', tone: 'danger' },
    limit: { label: '轮次用尽', tone: 'warn' },
    error: { label: '内部错误', tone: 'danger' },
    aborted: { label: '用户中断', tone: 'info' },
    incomplete: { label: '未结束', tone: 'info' },
  };

  const REASON_LABELS = {
    network: '网络连接失败',
    http_status: '上游 HTTP 异常',
    invalid_body: '响应体无法解析',
    empty_choice: '缺少有效候选',
    mixed_content: '工具夹带正文',
    multi_tool: '多工具并行调用',
    invalid_call: '工具结构/JSON 无效',
    unlisted_tool: '未开放工具',
    extra_arg: '夹带未声明参数',
    duplicate_id: '重复调用 ID',
    invalid_text: '文本未过基础校验',
  };

  const NO_TOOL_VALUE = '__none__';

  const el = {
    dateSelect: document.getElementById('date-select'),
    refreshBtn: document.getElementById('refresh-btn'),
    errorBanner: document.getElementById('error-banner'),
    errorText: document.getElementById('error-text'),
    retryBtn: document.getElementById('retry-btn'),
    noticeBanner: document.getElementById('notice-banner'),
    noticeText: document.getElementById('notice-text'),
    emptyState: document.getElementById('empty-state'),
    emptyTitle: document.getElementById('empty-title'),
    emptyDesc: document.getElementById('empty-desc'),
    dashboard: document.getElementById('dashboard'),
    kpiRequests: document.getElementById('kpi-requests'),
    kpiRequestsSub: document.getElementById('kpi-requests-sub'),
    kpiOkRate: document.getElementById('kpi-ok-rate'),
    kpiOkSub: document.getElementById('kpi-ok-sub'),
    kpiTokens: document.getElementById('kpi-tokens'),
    kpiTokensSub: document.getElementById('kpi-tokens-sub'),
    kpiSteps: document.getElementById('kpi-steps'),
    kpiStepsSub: document.getElementById('kpi-steps-sub'),
    outcomeList: document.getElementById('outcome-list'),
    toolTable: document.getElementById('tool-table'),
    toolTbody: document.getElementById('tool-tbody'),
    toolEmpty: document.getElementById('tool-empty'),
    filterOutcome: document.getElementById('filter-outcome'),
    filterTool: document.getElementById('filter-tool'),
    filterMinMs: document.getElementById('filter-min-ms'),
    filterReset: document.getElementById('filter-reset'),
    filterCount: document.getElementById('filter-count'),
    requestList: document.getElementById('request-list'),
    requestEmpty: document.getElementById('request-empty'),
    requestClearFilter: document.getElementById('request-clear-filter'),
    detailPanel: document.getElementById('detail-panel'),
    detailPlaceholder: document.getElementById('detail-placeholder'),
    detailBody: document.getElementById('detail-body'),
    detailMeta: document.getElementById('detail-meta'),
    detailOkNote: document.getElementById('detail-ok-note'),
    detailTimeline: document.getElementById('detail-timeline'),
  };

  const state = {
    dates: [],
    currentDate: '',
    report: null,
    selectedId: '',
    filteredRequests: [],
  };

  function node(tag, className, text) {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = text;
    return item;
  }

  function formatInt(n) {
    return typeof n === 'number' && Number.isFinite(n) ? n.toLocaleString('zh-CN') : '未知';
  }

  function formatMs(ms) {
    if (typeof ms !== 'number' || !Number.isFinite(ms)) return '未结束';
    return `${ms.toLocaleString('zh-CN')} ms`;
  }

  function formatToken(value) {
    return typeof value === 'number' && Number.isFinite(value) ? formatInt(value) : '未知';
  }

  function formatPercent(rate) {
    if (typeof rate !== 'number' || !Number.isFinite(rate)) return '—';
    return `${(rate * 100).toFixed(1)}%`;
  }

  function formatTimeShort(iso) {
    if (typeof iso !== 'string') return '—';
    const m = iso.match(/T(\d{2}:\d{2}:\d{2})/);
    return m ? `${m[1]} UTC` : iso;
  }

  function shortId(id) {
    if (typeof id !== 'string') return '—';
    return id.length > 12 ? `${id.slice(0, 8)}…` : id;
  }

  function outcomeInfo(outcome) {
    const key = outcome ?? 'incomplete';
    return OUTCOME_META[key] ?? { label: String(key), tone: 'info' };
  }

  function makeBadge(outcome) {
    const info = outcomeInfo(outcome);
    const code = outcome ?? 'incomplete';
    const text = outcome ? `${info.label} · ${code}` : info.label;
    return node('span', `badge tone-${info.tone}`, text);
  }

  function formatUsageSummary(usage) {
    if (!usage || usage.modelCalls === 0) return '输入 未知 / 输出 未知';
    const inText = formatToken(usage.inputTokens);
    const outText = formatToken(usage.outputTokens);
    const missingParts = [];
    if (usage.inputTokens !== null && usage.inputMissing > 0) missingParts.push(`输入缺 ${usage.inputMissing} 次`);
    if (usage.outputTokens !== null && usage.outputMissing > 0) missingParts.push(`输出缺 ${usage.outputMissing} 次`);
    const suffix = missingParts.length ? `（另有${missingParts.join('、')}，未按 0 计）` : '';
    return `输入 ${inText} / 输出 ${outText}${suffix}`;
  }

  function showError(message) {
    el.errorText.textContent = message;
    el.errorBanner.hidden = false;
  }

  function clearError() {
    el.errorText.textContent = '';
    el.errorBanner.hidden = true;
  }

  function showNotice(parts) {
    if (!parts.length) {
      el.noticeText.textContent = '';
      el.noticeBanner.hidden = true;
      return;
    }
    el.noticeText.textContent = parts.join('；');
    el.noticeBanner.hidden = false;
  }

  function showEmpty(title, desc) {
    el.emptyTitle.textContent = title;
    el.emptyDesc.textContent = desc;
    el.emptyState.hidden = false;
    el.dashboard.hidden = true;
  }

  function syncThemeButtons() {
    const current = document.documentElement.dataset.theme === 'day' ? 'day' : 'night';
    for (const btn of document.querySelectorAll('[data-theme-set]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.themeSet === current));
    }
  }

  function setTheme(theme) {
    const next = theme === 'day' ? 'day' : 'night';
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem('theme', next);
    } catch {}
    syncThemeButtons();
  }

  async function fetchJson(url) {
    const res = await fetch(url, { cache: 'no-store' });
    let data = null;
    try {
      data = await res.json();
    } catch {}
    if (!res.ok) {
      const msg = data && typeof data.error === 'string' ? data.error : `请求失败（HTTP ${res.status}）`;
      throw new Error(msg);
    }
    return data;
  }

  function populateDateSelect(dates) {
    el.dateSelect.replaceChildren();
    if (!dates.length) {
      const opt = node('option', '', '无可用日期');
      opt.value = '';
      el.dateSelect.append(opt);
      el.dateSelect.disabled = true;
      return;
    }
    for (const date of dates) {
      const opt = node('option', '', date);
      opt.value = date;
      el.dateSelect.append(opt);
    }
    el.dateSelect.disabled = false;
  }

  function renderSummary(report) {
    const { summary, stats } = report;

    el.kpiRequests.textContent = formatInt(summary.requests);
    const reqSubs = [];
    if (summary.incompleteRequests > 0) {
      reqSubs.push(`已完成 ${summary.completedRequests} · 未结束 ${summary.incompleteRequests}`);
    }
    if (summary.avgMs !== null && summary.p95Ms !== null) {
      reqSubs.push(`平均 ${formatMs(summary.avgMs)} · P95 ${formatMs(summary.p95Ms)}`);
    } else {
      reqSubs.push('暂无已完成请求耗时');
    }
    el.kpiRequestsSub.textContent = reqSubs.join(' · ');

    el.kpiOkRate.textContent = formatPercent(summary.okRate);
    el.kpiOkSub.textContent = `正常返回 ${formatInt(summary.okRequests)} / 共 ${formatInt(summary.requests)} · 仅表示程序正常返回，不代表订场成功`;

    const tokens = summary.tokens;
    el.kpiTokens.textContent = `${formatToken(tokens.inputTokens)} / ${formatToken(tokens.outputTokens)}`;
    if (tokens.modelCalls === 0) {
      el.kpiTokensSub.textContent = '当日无模型调用记录';
    } else if (tokens.inputReported === 0 && tokens.outputReported === 0) {
      el.kpiTokensSub.textContent = `共 ${tokens.modelCalls} 次模型调用，均未返回 token 用量（按未知显示，不计为 0）`;
    } else if (tokens.inputMissing > 0 || tokens.outputMissing > 0) {
      el.kpiTokensSub.textContent = `仅汇总已上报调用：输入 ${tokens.inputReported}/${tokens.modelCalls}、输出 ${tokens.outputReported}/${tokens.modelCalls}，缺失项未按 0 计入`;
    } else {
      el.kpiTokensSub.textContent = `已覆盖全部 ${tokens.modelCalls} 次模型调用`;
    }

    el.kpiSteps.textContent = `模型 ${formatInt(summary.modelCalls)} · 工具 ${formatInt(summary.toolCalls)}`;
    const stepSubs = [`有效事件 ${formatInt(stats.validEvents)} 条`];
    if (stats.corruptLines > 0) stepSubs.push(`损坏行 ${formatInt(stats.corruptLines)} 条`);
    if (stats.incompleteTail) stepSubs.push('含 1 条未写完半行');
    if (stats.truncated) stepSubs.push('大文件已截断');
    el.kpiStepsSub.textContent = stepSubs.join(' · ');

    const notices = [];
    if (stats.corruptLines > 0) notices.push(`已跳过 ${stats.corruptLines} 条损坏或格式不合法的记录行`);
    if (stats.incompleteTail) notices.push('文件末尾检测到正在写入的半行，已安全忽略');
    if (stats.truncated) notices.push('文件超出单次读取大小上限，仅展示前段记录');
    showNotice(notices);
  }

  function renderOutcomes(report) {
    el.outcomeList.replaceChildren();
    const { summary } = report;
    const total = summary.requests;
    const entries = Object.entries(summary.outcomes);
    if (summary.incompleteRequests > 0) {
      entries.push(['incomplete', summary.incompleteRequests]);
    }
    entries.sort((a, b) => b[1] - a[1]);

    if (!entries.length) {
      el.outcomeList.append(node('p', 'hint empty-inline', '暂无结果分布数据。'));
      return;
    }

    for (const [key, count] of entries) {
      const outcomeKey = key === 'incomplete' ? null : key;
      const info = outcomeInfo(outcomeKey);
      const row = node('div', 'outcome-row');

      const labelWrap = node('div', 'outcome-label');
      labelWrap.append(makeBadge(outcomeKey));

      const pct = total > 0 ? ((count / total) * 100).toFixed(1) : '0.0';
      const num = node('span', 'outcome-num', `${formatInt(count)} 次 (${pct}%)`);

      const bar = node('progress', `bar tone-${info.tone}`);
      bar.max = Math.max(total, 1);
      bar.value = count;
      bar.setAttribute('aria-label', `${info.label} ${count} 次`);

      row.append(labelWrap, num, bar);
      el.outcomeList.append(row);
    }
  }

  function renderTools(report) {
    el.toolTbody.replaceChildren();
    if (!report.tools.length) {
      el.toolTable.hidden = true;
      el.toolEmpty.hidden = false;
      return;
    }
    el.toolTable.hidden = false;
    el.toolEmpty.hidden = true;

    for (const item of report.tools) {
      const tr = node('tr');
      tr.append(
        node('td', 'tool-name', item.tool),
        node('td', 'num', formatInt(item.count)),
        node('td', 'num', formatInt(item.errorCount)),
        node('td', 'num', formatMs(item.avgMs)),
        node('td', 'num', formatMs(item.p95Ms)),
      );
      el.toolTbody.append(tr);
    }
  }

  function populateFilterOptions(report) {
    const prevOutcome = el.filterOutcome.value;
    const prevTool = el.filterTool.value;

    el.filterOutcome.replaceChildren();
    const allOutcome = node('option', '', '全部结果');
    allOutcome.value = '';
    el.filterOutcome.append(allOutcome);

    const presentOutcomes = new Set();
    for (const req of report.requests) {
      presentOutcomes.add(req.outcome ?? 'incomplete');
    }
    for (const key of Object.keys(OUTCOME_META)) {
      if (!presentOutcomes.has(key)) continue;
      const opt = node('option', '', `${OUTCOME_META[key].label} (${key})`);
      opt.value = key;
      el.filterOutcome.append(opt);
    }
    el.filterOutcome.value = presentOutcomes.has(prevOutcome) ? prevOutcome : '';

    el.filterTool.replaceChildren();
    const allTool = node('option', '', '全部工具');
    allTool.value = '';
    el.filterTool.append(allTool);

    const noTool = node('option', '', '无工具调用');
    noTool.value = NO_TOOL_VALUE;
    el.filterTool.append(noTool);

    const toolSet = new Set();
    for (const req of report.requests) {
      for (const t of req.tools) toolSet.add(t);
    }
    const sortedTools = [...toolSet].sort((a, b) => a.localeCompare(b));
    for (const toolName of sortedTools) {
      const opt = node('option', '', toolName);
      opt.value = toolName;
      el.filterTool.append(opt);
    }
    if (prevTool === NO_TOOL_VALUE || toolSet.has(prevTool)) {
      el.filterTool.value = prevTool;
    } else {
      el.filterTool.value = '';
    }
  }

  function applyFilters() {
    const report = state.report;
    if (!report) return;

    const outcomeFilter = el.filterOutcome.value;
    const toolFilter = el.filterTool.value;
    const minMsRaw = el.filterMinMs.value.trim();
    const minMs = minMsRaw === '' ? null : Number(minMsRaw);
    const validMinMs = minMs !== null && Number.isFinite(minMs) && minMs >= 0 ? minMs : null;

    const filtered = report.requests.filter((req) => {
      if (outcomeFilter) {
        const key = req.outcome ?? 'incomplete';
        if (key !== outcomeFilter) return false;
      }
      if (toolFilter) {
        if (toolFilter === NO_TOOL_VALUE) {
          if (req.tools.length > 0) return false;
        } else if (!req.tools.includes(toolFilter)) {
          return false;
        }
      }
      if (validMinMs !== null) {
        if (req.ms === null || req.ms < validMinMs) return false;
      }
      return true;
    });

    state.filteredRequests = filtered;
    el.filterCount.textContent = `显示 ${formatInt(filtered.length)} / 共 ${formatInt(report.requests.length)} 条请求`;

    if (state.selectedId && !filtered.some((r) => r.requestId === state.selectedId)) {
      state.selectedId = filtered.length ? filtered[0].requestId : '';
    } else if (!state.selectedId && filtered.length) {
      state.selectedId = filtered[0].requestId;
    }

    renderRequestList();
    renderDetail();
  }

  function renderRequestList() {
    el.requestList.replaceChildren();
    const items = state.filteredRequests;

    if (!items.length) {
      el.requestList.hidden = true;
      el.requestEmpty.hidden = false;
      return;
    }

    el.requestList.hidden = false;
    el.requestEmpty.hidden = true;

    for (const req of items) {
      const li = node('li');
      const btn = node('button', 'req-row');
      btn.type = 'button';
      btn.dataset.requestId = req.requestId;
      btn.setAttribute('aria-pressed', String(req.requestId === state.selectedId));

      const top = node('div', 'req-top');
      const left = node('div', 'req-left');
      left.append(makeBadge(req.outcome));
      left.append(node('span', 'req-time', formatTimeShort(req.at)));
      const idSpan = node('span', 'req-id', shortId(req.requestId));
      idSpan.title = req.requestId;
      left.append(idSpan);

      const msSpan = node('span', 'req-ms', formatMs(req.ms));
      top.append(left, msSpan);

      const bottom = node('div', 'req-bottom');
      const toolsWrap = node('div', 'req-tools');
      toolsWrap.append(node('span', 'tool-chip muted', `${req.rounds} 轮`));
      if (req.tools.length) {
        for (const t of req.tools) {
          toolsWrap.append(node('span', 'tool-chip', t));
        }
      } else {
        toolsWrap.append(node('span', 'tool-chip muted', '无工具'));
      }

      const tokenText = `入 ${formatToken(req.usage.inputTokens)} / 出 ${formatToken(req.usage.outputTokens)}`;
      const tokSpan = node('span', 'req-tokens', tokenText);
      bottom.append(toolsWrap, tokSpan);

      btn.append(top, bottom);
      btn.addEventListener('click', () => {
        selectRequest(req.requestId, false);
      });
      li.append(btn);
      el.requestList.append(li);
    }
  }

  function selectRequest(requestId, focusDetail) {
    state.selectedId = requestId;
    for (const btn of el.requestList.querySelectorAll('.req-row')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.requestId === requestId));
    }
    renderDetail();
    if (focusDetail) {
      el.detailPanel.focus();
    }
  }

  function addMetaItem(label, contentNodeOrText) {
    const box = node('div', 'meta-item');
    box.append(node('div', 'meta-label', label));
    const val = node('div', 'meta-val');
    if (typeof contentNodeOrText === 'string') {
      val.textContent = contentNodeOrText;
    } else {
      val.append(contentNodeOrText);
    }
    box.append(val);
    el.detailMeta.append(box);
  }

  function renderDetail() {
    const req = state.filteredRequests.find((r) => r.requestId === state.selectedId);
    if (!req) {
      el.detailPlaceholder.hidden = false;
      el.detailBody.hidden = true;
      return;
    }

    el.detailPlaceholder.hidden = true;
    el.detailBody.hidden = false;

    el.detailMeta.replaceChildren();
    addMetaItem('请求 ID', req.requestId);
    addMetaItem('最终结果', makeBadge(req.outcome));
    addMetaItem('结束时间 (UTC)', req.at);
    addMetaItem('总耗时 / 轮数', `${formatMs(req.ms)} · ${req.rounds} 轮`);
    addMetaItem('Token 用量', formatUsageSummary(req.usage));
    addMetaItem('涉及工具', req.tools.length ? req.tools.join(', ') : '无');

    el.detailOkNote.hidden = req.outcome !== 'ok';

    el.detailTimeline.replaceChildren();
    if (!req.steps.length) {
      el.detailTimeline.append(
        node('p', 'hint empty-inline', '该请求在进入模型调用前已结束，没有模型或工具步骤。'),
      );
      return;
    }

    const maxStepMs = Math.max(1, ...req.steps.map((s) => s.ms));
    const rounds = new Map();
    for (const step of req.steps) {
      let list = rounds.get(step.round);
      if (!list) {
        list = [];
        rounds.set(step.round, list);
      }
      list.push(step);
    }

    for (const [roundNo, steps] of rounds.entries()) {
      const group = node('section', 'round-group');
      group.append(node('div', 'round-head', `第 ${roundNo} 轮`));
      const list = node('div', 'step-list');

      for (const step of steps) {
        const item = node('div', 'step-item');
        const top = node('div', 'step-top');
        const title = node('div', 'step-title');

        const isModel = step.type === 'model';
        title.append(node('span', `step-kind ${isModel ? 'model' : 'tool'}`, isModel ? '模型' : '工具'));
        const actionText = isModel
          ? step.tool
            ? `选择工具：${step.tool}`
            : '直接回复 / 未选工具'
          : `执行工具：${step.tool}`;
        title.append(node('span', 'step-detail', actionText));

        top.append(title, makeBadge(step.outcome));

        const info = outcomeInfo(step.outcome);
        const bar = node('progress', `bar tone-${info.tone}`);
        bar.max = maxStepMs;
        bar.value = step.ms;
        bar.setAttribute('aria-label', `${isModel ? '模型' : '工具'}耗时 ${step.ms} 毫秒`);

        const sub = node('div', 'step-sub');
        sub.append(node('span', '', `耗时 ${formatMs(step.ms)} · ${formatTimeShort(step.at)}`));
        if (isModel) {
          const inTok = formatToken(step.usage ? step.usage.inputTokens : undefined);
          const outTok = formatToken(step.usage ? step.usage.outputTokens : undefined);
          sub.append(node('span', '', `Token：输入 ${inTok} / 输出 ${outTok}`));
          const diagParts = [];
          if (typeof step.status === 'number') diagParts.push(`HTTP ${step.status}`);
          if (step.reason) diagParts.push(`${REASON_LABELS[step.reason] || step.reason} (${step.reason})`);
          if (diagParts.length) sub.append(node('span', '', `诊断：${diagParts.join(' · ')}`));
        }

        item.append(top, bar, sub);
        list.append(item);
      }

      group.append(list);
      el.detailTimeline.append(group);
    }
  }

  async function loadDay(date) {
    clearError();
    state.currentDate = date;
    state.selectedId = '';
    try {
      const report = await fetchJson(`/api/day?date=${encodeURIComponent(date)}`);
      state.report = report;

      if (!report.requests.length) {
        const noticeParts = [];
        if (report.stats.corruptLines > 0) noticeParts.push(`已跳过 ${report.stats.corruptLines} 条损坏行`);
        if (report.stats.incompleteTail) noticeParts.push('文件末尾检测到正在写入的半行，已安全忽略');
        if (report.stats.truncated) noticeParts.push('文件超出单次读取上限');
        showNotice(noticeParts);
        showEmpty(`${date} 暂无有效追踪记录`, '该日期文件为空或仅含损坏记录，请切换其他日期或稍后刷新。');
        return;
      }

      el.emptyState.hidden = true;
      el.dashboard.hidden = false;
      renderSummary(report);
      renderOutcomes(report);
      renderTools(report);
      populateFilterOptions(report);
      applyFilters();
    } catch (error) {
      state.report = null;
      showNotice([]);
      el.dashboard.hidden = true;
      const msg = error instanceof Error ? error.message : '加载追踪数据失败';
      showError(`加载 ${date} 失败：${msg}`);
      showEmpty('加载失败', '请确认本机追踪查看器仍在运行，然后点击“重试”或切换日期。');
    }
  }

  async function loadDates(preferredDate) {
    clearError();
    showNotice([]);
    try {
      const data = await fetchJson('/api/dates');
      const dates = Array.isArray(data.dates) ? data.dates : [];
      state.dates = dates;
      populateDateSelect(dates);

      if (!dates.length) {
        state.currentDate = '';
        state.report = null;
        showEmpty(
          '暂无追踪记录',
          '启动服务时设置 AGENT_TRACE=1，助手执行后会按 UTC 日期生成脱敏追踪文件，刷新本页即可查看。',
        );
        return;
      }

      const target = preferredDate && dates.includes(preferredDate) ? preferredDate : dates[0];
      el.dateSelect.value = target;
      await loadDay(target);
    } catch (error) {
      state.dates = [];
      state.report = null;
      populateDateSelect([]);
      const msg = error instanceof Error ? error.message : '无法连接追踪服务';
      showError(`加载日期列表失败：${msg}`);
      showEmpty('无法连接本机追踪查看器', '请确认查看器进程未退出，然后点击“重试”。');
    }
  }

  function resetFilters() {
    el.filterOutcome.value = '';
    el.filterTool.value = '';
    el.filterMinMs.value = '';
    applyFilters();
  }

  // 事件绑定与键盘导航
  for (const btn of document.querySelectorAll('[data-theme-set]')) {
    btn.addEventListener('click', () => setTheme(btn.dataset.themeSet));
  }

  el.dateSelect.addEventListener('change', () => {
    if (el.dateSelect.value) loadDay(el.dateSelect.value);
  });

  el.refreshBtn.addEventListener('click', () => loadDates(state.currentDate));
  el.retryBtn.addEventListener('click', () => {
    if (state.currentDate && state.dates.includes(state.currentDate)) {
      loadDay(state.currentDate);
    } else {
      loadDates(state.currentDate);
    }
  });

  el.filterOutcome.addEventListener('change', applyFilters);
  el.filterTool.addEventListener('change', applyFilters);
  el.filterMinMs.addEventListener('input', applyFilters);
  el.filterReset.addEventListener('click', resetFilters);
  el.requestClearFilter.addEventListener('click', resetFilters);

  el.requestList.addEventListener('keydown', (event) => {
    const buttons = [...el.requestList.querySelectorAll('.req-row')];
    if (!buttons.length) return;
    const idx = buttons.indexOf(document.activeElement);
    if (idx === -1) return;

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const nextIdx = event.key === 'ArrowDown'
        ? Math.min(buttons.length - 1, idx + 1)
        : Math.max(0, idx - 1);
      const target = buttons[nextIdx];
      target.focus();
      if (target.dataset.requestId) selectRequest(target.dataset.requestId, false);
    } else if (event.key === 'Home') {
      event.preventDefault();
      buttons[0].focus();
      if (buttons[0].dataset.requestId) selectRequest(buttons[0].dataset.requestId, false);
    } else if (event.key === 'End') {
      event.preventDefault();
      const last = buttons[buttons.length - 1];
      last.focus();
      if (last.dataset.requestId) selectRequest(last.dataset.requestId, false);
    } else if (event.key === 'Enter') {
      const target = buttons[idx];
      if (target.dataset.requestId) {
        event.preventDefault();
        selectRequest(target.dataset.requestId, true);
      }
    }
  });

  el.detailPanel.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.selectedId) {
      const activeRow = [...el.requestList.querySelectorAll('.req-row')]
        .find((btn) => btn.dataset.requestId === state.selectedId);
      if (activeRow) activeRow.focus();
    }
  });

  syncThemeButtons();
  loadDates();
})();
