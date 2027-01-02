// 管理习惯只展示服务端核对过的提议。确认时只交回当前提议的标识。
(() => {
  const dialog = $('pref-panel');
  const edit = $('pref-edit');
  const review = $('pref-review');
  const status = $('pref-status');
  const error = $('pref-error');
  const slots = ['weekday', 'weekend'];
  const fields = { courts: 'courts', count: 'courtsNeeded', weekday: 'weekdayWindow', weekend: 'weekendWindow' };
  let current;
  let busy = false;
  let generation = 0;

  function readForm() {
    const next = {};
    const courts = $('pref-courts').value.normalize('NFKC').trim().toUpperCase();
    if (courts) {
      const list = courts.split(/[\s、,]+/);
      if (!list.every(c => /^(A([1-9]|10)|B[1-7]|V[1-3])$/.test(c))) throw new Error('场号仅限 A1–A10、B1–B7、V1–V3。');
      if (new Set(list).size !== list.length) throw new Error('场号不能重复。');
      next.courts = list;
    }
    const count = $('pref-count').value;
    if (count) {
      if (!/^[1-4]$/.test(count)) throw new Error('块数只能选 1 至 4。');
      next.courtsNeeded = Number(count);
      if (next.courts && next.courts.length < next.courtsNeeded) throw new Error('场地数量不够，请补充场号或调整块数。');
    }
    for (const slot of slots) {
      const pair = ['start', 'end'].map(key => $('pref-' + slot + '-' + key).value);
      if (!pair[0] && !pair[1]) continue;
      if (!pair.every(time => /^(0[89]|1\d|2[0-3]):00$/.test(time)) || pair[0] >= pair[1])
        throw new Error('请选择连续的整点时段，结束时间需晚于开始时间。');
      next[fields[slot]] = pair;
    }
    return next;
  }

  function validate() {
    if (!current || busy || current.proposal) return;
    status.textContent = '';
    error.textContent = '';
    $('pref-preview').disabled = true;
    for (const slot of slots) {
      $('pref-' + slot + '-clear').disabled = !$('pref-' + slot + '-start').value && !$('pref-' + slot + '-end').value;
    }
    try {
      const next = readForm();
      $('pref-preview').disabled = Object.values(fields).every(k => String(next[k]) === String(current.preferences[k]));
    } catch (e) {
      error.textContent = e.message;
    }
  }

  function populate(values) {
    $('pref-owner').checked = false;
    $('pref-import').disabled = true;
    $('pref-courts').value = values.courts?.join('、') ?? '';
    $('pref-count').value = String(values.courtsNeeded ?? '');
    for (const slot of slots) {
      const [from, to] = values[fields[slot]] ?? ['', ''];
      $('pref-' + slot + '-start').value = from;
      $('pref-' + slot + '-end').value = to;
    }
  }

  function compare(before, after) {
    const display = (key, value) => key === 'count' ? value + ' 块' : value.join(key === 'courts' ? ' › ' : '–');
    for (const [key, field] of Object.entries(fields)) {
      const old = before?.[field];
      const value = after?.[field];
      const cell = $('pref-new-' + key);
      $('pref-old-' + key).textContent = !before ? '' : old ? display(key, old) : '未设置';
      cell.textContent = !after ? '' : value ? display(key, value) : old ? '删除' : '未设置';
      cell.classList.toggle('changed', String(old) !== String(value));
      cell.classList.toggle('removed', !!old && !value);
    }
  }

  function loading(action) {
    busy = !!action;
    $('pref-fields').disabled = busy;
    $('pref-save').disabled = busy || !current?.proposal;
    $('pref-cancel').disabled = busy;
    $('pref-close').disabled = action === 'save';
    status.textContent = !action ? '' : action === 'save' ? '正在保存…' : '正在核对习惯…';
  }

  function render(data, action) {
    current = data;
    const { preferences, proposal, canImport, message } = data;
    globalThis.bookingAgent.showPreferenceStatus?.(preferences);
    edit.hidden = !!proposal;
    review.hidden = !proposal;
    $('pref-import-area').hidden = !canImport;
    $('pref-clear').disabled = !Object.keys(preferences).length;
    $('pref-save').onclick = null;
    populate(preferences);
    compare(proposal && preferences, proposal?.next);
    loading();
    if (proposal) {
      const clear = !Object.keys(proposal.next).length;
      $('pref-save').textContent = clear ? '确认清空' : proposal.importing ? '确认导入' : '确认保存';
      $('pref-save').className = clear ? 'danger' : 'primary';
      $('pref-save').onclick = () => {
        if (current === data) return request({ action: 'save', proposalId: proposal.id, confirmed: true });
      };
      $('pref-cancel').focus();
    } else {
      validate();
      $('pref-courts').focus();
    }
    status.textContent = message || (proposal ? '请核对以下修改，尚未保存。'
      : action === 'save' ? '习惯已保存。' : action === 'cancel' ? '已取消修改。' : '');
  }

  function reset() {
    generation++;
    current = undefined;
    loading();
    populate({});
    compare();
    $('pref-save').onclick = null;
    $('pref-scope').textContent = error.textContent = '';
    edit.hidden = review.hidden = $('pref-reload').hidden = true;
    if (dialog.open) dialog.close();
  }

  async function request(fields) {
    if (busy || !dialog.open) return;
    const turn = generation;
    error.textContent = '';
    $('pref-reload').hidden = true;
    loading(fields.action);
    try {
      const data = await globalThis.bookingAgent.preferences(fields);
      if (turn !== generation) return;
      render(data, fields.action);
    } catch (e) {
      if (turn !== generation) return;
      // 保存回包丢失也不能复用旧提议。重新读取后才能知道服务器上的值。
      current = undefined;
      loading();
      populate({});
      compare();
      edit.hidden = review.hidden = true;
      $('pref-save').onclick = null;
      error.textContent = fields.action === 'save' ? '无法确认保存结果。请重新读取习惯后再核对。' : e.message || '无法核对习惯，请重新读取。';
      $('pref-reload').hidden = false;
    }
  }

  function open(data) {
    if (dialog.open) return;
    $('pref-scope').textContent = '当前订场账号 · ' + (state.header?.stadium?.name || '当前场馆') + ' · 羽毛球';
    dialog.showModal();
    if (data) render(data);
    else return request({ action: 'view' });
  }

  function close(event) {
    event?.preventDefault();
    if ($('pref-close').disabled) return;
    const id = current?.proposal?.id;
    const cancel = id && !busy;
    reset();
    if (cancel) return globalThis.bookingAgent.preferences({ action: 'cancel', proposalId: id }).catch(() => {});
  }

  for (const slot of slots) {
    for (const part of ['start', 'end']) {
      const first = part === 'start' ? 8 : 9;
      for (let h = first; h <= first + 14; h++) {
        const option = document.createElement('option');
        option.value = option.textContent = String(h).padStart(2, '0') + ':00';
        $('pref-' + slot + '-' + part).appendChild(option);
      }
    }
    $('pref-' + slot + '-clear').onclick = () => {
      $('pref-' + slot + '-start').value = $('pref-' + slot + '-end').value = '';
      validate();
    };
  }
  edit.onsubmit = event => event.preventDefault();
  edit.oninput = validate;
  $('pref-owner').onchange = () => { $('pref-import').disabled = !$('pref-owner').checked; };
  $('pref-import').onclick = () => {
    if (current?.canImport && !current.proposal && $('pref-owner').checked)
      return request({ action: 'import', version: current.version, belongsHere: true });
  };
  $('pref-preview').onclick = () => {
    if (!current || current.proposal || busy) return;
    validate();
    if (!$('pref-preview').disabled) return request({ action: 'preview', version: current.version, preferences: readForm() });
  };
  $('pref-clear').onclick = () => {
    if (current && !current.proposal && !$('pref-clear').disabled)
      return request({ action: 'preview', version: current.version, preferences: {} });
  };
  $('pref-cancel').onclick = () => {
    if (current?.proposal) return request({ action: 'cancel', proposalId: current.proposal.id });
  };
  $('pref-reload').onclick = () => request({ action: 'view' });
  $('pref-close').onclick = close;
  dialog.oncancel = close;
  globalThis.preferencePanel = { open, reset };
})();
