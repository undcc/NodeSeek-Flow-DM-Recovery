import { recoveryFailureCount, canRetryRecovery, recoveryTotal } from './engine.mjs';
import { saveArchive, closeArchiveParts } from './shared/archive-volumes.mjs';
import { pmValidateFile, pmFileName } from './shared/message-archive-core.mjs';

const paths = {
  arrow: 'm3 7.5 9 9 9-9',
  play: 'M8 6.5v11l9-5.5-9-5.5Z',
  pause: 'M9 6v12M15 6v12',
  download: 'M12 4v11m0 0-4-4m4 4 4-4M5 19h14',
  retry: 'M20 12a8 8 0 1 1-2.3-5.65M20 4v5h-5',
  check: 'm5 12.5 4.2 4.2L19 7',
};
export function recoveryUI(win, { engine, getAccount, onDownload = () => {} }) {
  const doc = win.document;
  const make = (tag, cls, value) => {
    const e = doc.createElement(tag);
    e.className = cls;
    e.dataset.flowOwned = '';
    if (value) e.textContent = value;
    return e;
  };
  const setText = (e, v) => {
    if (e.textContent !== String(v)) e.textContent = v;
  };
  function icon(key) {
    const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg'),
      path = doc.createElementNS(svg.namespaceURI, 'path');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    path.setAttribute('d', paths[key]);
    svg.append(path);
    return svg;
  }
  const btn = (cls, value) => {
    const b = make('button', cls, value);
    b.type = 'button';
    return b;
  };
  const root = make('section', 'nsfr-root'),
    toolbar = make('div', 'nsfr-toolbar'),
    toggle = btn('nsfr-toggle'),
    leading = make('span', 'nsfr-leading'),
    label = make('span', 'nsfr-toggle-label', '一键找回私信'),
    arrow = icon('arrow');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', 'nsfr-drawer');
  toggle.append(leading, label, arrow);
  const drawer = make('div', 'nsfr-drawer'),
    head = make('div', 'nsfr-head'),
    title = make('strong', 'nsfr-title', '找回历史私信'),
    pill = make('span', 'nsfr-pill'),
    actions = make('div', 'nsfr-actions'),
    setup = make('div', 'nsfr-setup'),
    progress = make('div', 'nsfr-progress'),
    range = make('div', 'nsfr-range'),
    numbers = make('div', 'nsfr-progress-caption'),
    bar = make('div', 'nsfr-track'),
    fill = make('div', 'nsfr-fill'),
    stats = make('div', 'nsfr-stats'),
    status = make('div', 'nsfr-status'),
    error = make('div', 'nsfr-error');
  drawer.id = 'nsfr-drawer';
  error.setAttribute('role', 'alert');
  status.setAttribute('role', 'status');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-label', '已持久保存的查找进度');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  bar.append(fill);
  const checkedSlot = make('span', 'nsfr-slot'),
    checkedText = make('span', 'nsfr-checked'),
    denominator = make('span', ''),
    counts = make('span', 'nsfr-ratio', '已检查 '),
    eta = make('span', 'nsfr-eta'),
    prefix = make('span', ''),
    etaSlot = make('span', 'nsfr-slot'),
    timeText = make('span', ''),
    timeUnit = make('span', ''),
    pct = make('strong', 'nsfr-pct');
  checkedSlot.append(checkedText);
  counts.append(checkedSlot, ' / ', denominator);
  etaSlot.append(timeText);
  eta.append(prefix, ' ', etaSlot, ' ', timeUnit);
  numbers.append(counts, eta, pct);
  const summary = make('div', 'nsfr-counts');
  const metrics = ['找到会话', '已保存消息', '未获取'].map((name) => {
    const cell =
        name === '未获取' ? btn('nsfr-stat nsfr-failures', name) : make('span', 'nsfr-stat', name),
      v = make('strong', '');
    cell.append(v);
    summary.append(cell);
    return v;
  });
  const input = (name, value) => {
    const wrap = make('label', 'nsfr-field'),
      caption = make('span', '', name),
      el = make('input', '');
    el.type = 'text';
    el.inputMode = 'decimal';
    el.value = String(value);
    wrap.append(caption, el);
    return { wrap, el, caption };
  };
  const start = input('扫描 UID 范围', 1),
    end = input('结束 UID', ''),
    interval = input('间隔', 2),
    unit = make('span', 'nsfr-unit', '秒'),
    auto = make('span', 'nsfr-auto', '自动');
  interval.wrap.classList.add('nsfr-interval');
  interval.wrap.append(unit);
  end.wrap.append(auto);
  start.el.inputMode = end.el.inputMode = 'numeric';
  const refresh = btn('nsfr-button nsfr-surface nsfr-refresh'),
    estimate = make('div', 'nsfr-muted');
  refresh.append(icon('retry'));
  refresh.title = '重新读取首页最新注册 UID';
  refresh.setAttribute('aria-label', refresh.title);
  const group = make('div', 'nsfr-uids');
  start.el.setAttribute('aria-label', '起始 UID');
  group.append(start.wrap, make('span', 'nsfr-dash', '–'), end.wrap, refresh);
  setup.append(group, estimate);
  stats.append(summary, interval.wrap);
  const titles = make('div', 'nsfr-titles');
  titles.append(title, pill);
  head.append(titles, actions);
  progress.append(range, numbers, bar, stats);
  drawer.append(head, status, setup, progress, error);
  drawer.hidden = true;
  root.append(drawer);
  let current = { task: null, running: false },
    opened = false,
    draft = false,
    downloaded = false,
    pending = false,
    logged = 0,
    lastUpdate = null,
    slow = false,
    disposed = false,
    suggestion = 0,
    coolTimer = 0,
    edited = false;
  const inspect = metrics[2].parentElement,
    details = make('dialog', 'nsfr-details'),
    rows = make('div', 'nsfr-rows'),
    close = btn('nsfr-button nsfr-gray', '关闭');
  inspect.setAttribute('aria-haspopup', 'dialog');
  details.setAttribute('aria-label', '未获取明细');
  const columns = make('div', 'nsfr-columns');
  columns.append(make('span', '', 'UID'), make('span', '', '原因'), make('span', '', '已尝试'));
  const heading = make('strong', 'nsfr-title', '未获取明细');
  details.append(heading, columns, rows, close);
  let displayed = '',
    historyOpen = false;
  function timeLabel(value) {
    return value && Number.isFinite(Date.parse(value))
      ? new Date(value).toLocaleString('zh-CN', { hour12: false })
      : '未记录';
  }
  function elapsedLabel(t) {
    const seconds = Math.floor((t.elapsedMs ?? t.activeMs ?? 0) / 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return (
      (t.estimatedElapsed || t.elapsedMs == null ? '约 ' : '') +
      pad(Math.floor(seconds / 3600)) +
      ':' +
      pad(Math.floor(seconds / 60) % 60) +
      ':' +
      pad(seconds % 60)
    );
  }
  function timingRows(t) {
    const info = [['开始时间', timeLabel(t.createdAt)]];
    if (t.pausedAt)
      info.push(['最近暂停', timeLabel(t.pausedAt)], ['暂停原因', t.pauseReason || '未记录']);
    if (t.resumedAt) info.push(['最近继续', timeLabel(t.resumedAt)]);
    if (t.status === 'running' && !current.running && !current.elsewhere)
      info.push(['意外中断', '中断时间未知']);
    if (t.interruptedCheckpoint) info.push(['中断前保存', timeLabel(t.interruptedCheckpoint)]);
    info.push(['最后保存', timeLabel(t.savedAt || t.updatedAt)]);
    if (t.status === 'completed') info.push(['完成时间', timeLabel(t.completedAt)]);
    if (t.status === 'ended') info.push(['结束时间', timeLabel(t.endedAt)]);
    info.push(['累计运行', elapsedLabel(t)], ['跳过无用户', t.missingCount || 0]);
    return info.map(([key, value]) => {
      const row = make('div', 'nsfr-time-row');
      row.append(make('span', '', key), make('span', '', String(value)));
      return row;
    });
  }
  function updateDetails(t) {
    if (!details.open || historyOpen) return;
    const key = JSON.stringify(t.failed);
    if (displayed === key) return;
    displayed = key;
    const fragment = doc.createDocumentFragment();
    for (const r of t.failed) {
      const row = make('div', 'nsfr-columns');
      row.append(
        make('span', '', r.start === r.end ? String(r.start) : r.start + '–' + r.end),
        make('span', '', r.message || '未能获取'),
        make('span', '', r.attempts + ' / 3')
      );
      fragment.append(row);
    }
    if (!t.failed.length) fragment.append(make('div', 'nsfr-muted', '暂无未获取项'));
    rows.replaceChildren(fragment);
  }
  inspect.onclick = () => openDetails(false);
  function openDetails(history) {
    if (!current.task || details.open || disposed) return;
    historyOpen = history;
    columns.hidden = history;
    setText(heading, history ? '历史任务' : '未获取明细');
    details.setAttribute('aria-label', heading.textContent);
    heading.tabIndex = -1;
    root.append(details);
    if (details.showModal) details.showModal();
    else details.open = true;
    updateDetails(current.task);
    heading.focus({ preventScroll: true });
  }
  function closeDetails() {
    if (details.open) {
      if (details.close) details.close();
      else details.open = false;
    }
    details.remove();
    rows.replaceChildren();
    displayed = '';
    if (!disposed && historyOpen && !more.hidden) more.focus({ preventScroll: true });
    historyOpen = false;
  }
  close.onclick = closeDetails;
  details.addEventListener('close', () => {
    if (!details.open) closeDetails();
  });
  const moreWrap = make('div', 'nsfr-overflow'),
    more = btn('nsfr-button nsfr-quiet nsfr-more', '更多'),
    menu = make('div', 'nsfr-menu');
  more.append(icon('arrow'));
  menu.id = 'nsfr-menu';
  more.setAttribute('aria-controls', menu.id);
  moreWrap.append(more, menu);
  actions.append(moreWrap);
  function showMenu(open) {
    menu.hidden = !open;
    more.setAttribute('aria-expanded', String(open));
  }
  showMenu(false);
  more.onclick = () => showMenu(menu.hidden);
  function outside(e) {
    if (!moreWrap.contains(e.target)) showMenu(false);
  }
  function keyDown(e) {
    if (!menu.hidden && e.key === 'Escape') {
      showMenu(false);
      more.focus();
      e.preventDefault();
      e.stopPropagation();
    } else if (e.key === 'Escape' && opened && drawer.contains(e.target)) {
      toggle.click();
      toggle.focus();
    } else if (moreWrap.contains(e.target) && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault();
      showMenu(true);
      const items = [...menu.querySelectorAll('button:not([hidden]):enabled')];
      const i = items.indexOf(doc.activeElement);
      items[
        i < 0
          ? e.key === 'ArrowDown'
            ? 0
            : items.length - 1
          : (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
      ]?.focus();
    }
  }
  doc.addEventListener('pointerdown', outside, true);
  doc.addEventListener('focusin', outside, true);
  moreWrap.addEventListener('keydown', keyDown);
  drawer.addEventListener('keydown', (e) => {
    if (!moreWrap.contains(e.target)) keyDown(e);
  });
  const buttons = {};
  function action(key, value, cls, fn, image = '', secondary = false) {
    const b = btn('nsfr-button ' + cls),
      caption = make('span', '', value);
    if (image) b.append(icon(image));
    b.append(caption);
    b.addEventListener('click', () => {
      showMenu(false);
      void execute(fn);
    });
    buttons[key] = b;
    (secondary ? menu : actions).append(b);
    return b;
  }
  let actionError = '',
    errorPhase = '';
  async function execute(fn) {
    if (pending || disposed) return;
    pending = true;
    actionError = '';
    setText(error, '');
    try {
      await fn();
    } catch (e) {
      if (e.status === 429 && e.retryAt) current = { ...current, retryAt: e.retryAt };
      else actionError = e.message;
    } finally {
      pending = false;
      if (!disposed) render(current);
    }
  }
  const number = (e) => {
    if (!e.value.trim() || !Number.isFinite(Number(e.value))) throw Error('请输入有效数字');
    return Number(e.value);
  };
  async function suggest() {
    const token = ++suggestion;
    refresh.disabled = true;
    try {
      const result = await engine.endUid();
      if (disposed || token !== suggestion) return;
      end.el.value = String(result.uid);
      end.el.dataset.source = result.at;
      auto.hidden = false;
      end.el.title = '首页最新可见 UID';
      updateEstimate();
    } finally {
      refresh.disabled = false;
    }
  }
  auto.hidden = true;
  refresh.onclick = () => void execute(suggest);
  end.el.addEventListener('input', () => {
    suggestion++;
    delete end.el.dataset.source;
    end.el.removeAttribute('title');
    auto.hidden = true;
  });
  function updateEstimate() {
    try {
      const count = Math.max(0, number(end.el) - number(start.el) + 1),
        seconds = count * Math.max(0, number(interval.el));
      setText(
        estimate,
        count ? '共 ' + count.toLocaleString() + ' 个 UID · 约 ' + duration(seconds) : '暂无新增范围'
      );
    } catch {
      setText(estimate, '');
    }
  }
  for (const field of [start.el, end.el, interval.el])
    field.addEventListener('input', () => {
      if (field === interval.el && !draft) edited = true;
      if (draft || !current.task) updateEstimate();
      else render(current);
    });
  const duration = (seconds) =>
    seconds >= 3600
      ? (seconds / 3600).toFixed(1) + ' 小时'
      : seconds >= 60
      ? Math.ceil(seconds / 60) + ' 分钟'
      : Math.ceil(seconds) + ' 秒';
  function save(file, name) {
    const account = String(file.account),
      filename = pmFileName(name);
    return saveArchive(
      doc,
      JSON.stringify(file),
      filename,
      name.endsWith('failures') ? 'failures' : 'messages',
      (value, fileName) => {
        const url = win.URL.createObjectURL(new win.Blob([value], { type: 'application/json' })),
          link = make('a', '');
        link.href = url;
        link.download = fileName;
        link.click();
        win.setTimeout(() => win.URL.revokeObjectURL(url), 30000);
      },
      () => !disposed && account === String(getAccount()) && file.site === win.location.origin
    );
  }
  action('cancel', '取消', 'nsfr-quiet', () => {
    draft = false;
  });
  action(
    'history',
    '历史任务',
    'nsfr-quiet',
    async () => {
      const owner = getAccount(),
        data = await engine.history();
      if (
        disposed ||
        getAccount() !== owner ||
        current.running ||
        current.elsewhere ||
        details.open ||
        data.tasks.at(-1)?.id !== current.task?.id
      )
        return;
      openDetails(true);
      rows.replaceChildren();
      for (const t of [...data.tasks].reverse()) {
        const item = make('details', 'nsfr-history-item'),
          row = make('summary', 'nsfr-history-row');
        const name = t.historyTargets ? '历史补查' : 'UID ' + t.startUid + '–' + t.endUid;
        row.append(
          make('span', '', name + ' · ' + timeLabel(t.createdAt)),
          make(
            'span',
            '',
            t.checked + ' / ' + recoveryTotal(t) + ' · 未获取 ' + recoveryFailureCount(t)
          )
        );
        const info = make('div', 'nsfr-history-info');
        item.append(row, info);
        item.addEventListener('toggle', () => {
          if (item.open && !info.childElementCount) info.append(...timingRows(t));
        });
        rows.append(item);
      }
      rows.append(
        make(
          'p',
          'nsfr-muted',
          '去重后未获取 ' + data.remaining + ' 个，可补查 ' + data.retryable + ' 个'
        )
      );
      const controls = make('div', 'nsfr-history-actions');
      rows.append(controls);
      if (data.remaining || data.tasks.some((t) => t.unchecked?.length)) {
        const exportList = btn('nsfr-button nsfr-surface', '下载历史清单');
        exportList.onclick = () => {
          closeDetails();
          if (getAccount() === owner) void execute(() => saveFailures(data.tasks, data.gaps));
        };
        controls.append(exportList);
      }
      if (data.retryable && ['completed', 'ended'].includes(current.task.status)) {
        const retry = btn('nsfr-button nsfr-green', '补查剩余 ' + data.retryable + ' 项');
        retry.onclick = () => {
          closeDetails();
          void execute(async () => {
            await engine.retryHistory(number(interval.el));
            downloaded = false;
          });
        };
        controls.append(retry);
      }
    },
    '',
    true
  );
  buttons.history.setAttribute('aria-haspopup', 'dialog');
  async function saveFailures(tasks, gaps) {
    const site = win.location.origin,
      account = getAccount();
    await save(
      {
        format: 'nodeseek-private-message-failures',
        schema: 1,
        site,
        account,
        exportedAt: new Date().toISOString(),
        gaps,
        tasks: tasks.map((t) => ({
          id: t.id,
          historyTargets: t.historyTargets,
          startUid: t.startUid,
          endUid: t.endUid,
          lastCheckedUid: t.lastCheckedUid,
          status: t.status,
          failed: t.failed,
          unchecked: t.unchecked || [],
        })),
      },
      'recovery-failures'
    );
  }
  action(
    'failures',
    '未获取清单',
    'nsfr-quiet',
    async () => {
      const file = await engine.exportFile();
      if (
        !disposed &&
        file.site === win.location.origin &&
        String(file.account) === String(getAccount())
      )
        await saveFailures(file.tasks);
    },
    '',
    true
  );
  action(
    'new',
    '新范围',
    'nsfr-quiet',
    async () => {
      const t = current.task,
        owner = getAccount();
      const next = ['completed', 'ended'].includes(t.status)
        ? (await engine.history()).nextRangeStart
        : t.startUid;
      if (
        disposed ||
        owner !== getAccount() ||
        current.task?.id !== t.id ||
        current.task?.revision !== t.revision ||
        current.running ||
        current.elsewhere
      )
        return;
      draft = true;
      start.el.value = String(next);
      end.el.value = '';
      delete end.el.dataset.source;
      auto.hidden = true;
      render(current);
      await suggest();
    },
    '',
    true
  );
  action(
    'finish',
    '结束本轮',
    'nsfr-quiet nsfr-danger',
    () => {
      if (win.confirm('结束本轮后将保留已找到的记录和未获取清单，当前范围不能继续。确认结束？'))
        return engine.finish();
    },
    '',
    true
  );
  action(
    'start',
    '开始找回',
    'nsfr-green',
    async () => {
      const spec = {
        startUid: number(start.el),
        endUid: number(end.el),
        intervalSeconds: number(interval.el),
        source: end.el.dataset.source
          ? { kind: 'homepage-new-members', at: end.el.dataset.source }
          : null,
      };
      if (
        draft &&
        !['completed', 'ended'].includes(current.task.status) &&
        !win.confirm('新范围开始后将结束上一轮，已保存的记录会保留。确认开始？')
      )
        return;
      await engine.start(spec);
      draft = false;
      downloaded = false;
    },
    'play'
  );
  action('pause', '暂停', 'nsfr-pause', () => engine.pause(), 'pause');
  action('import', '选择导入', 'nsfr-green', () => {
    mount();
    importTarget?.click();
  });
  action(
    'download',
    '下载已有',
    'nsfr-surface',
    async () => {
      const file = await engine.exportFile();
      pmValidateFile(file, win.location.origin + '|' + getAccount());
      if (!(await save(file, 'recovery'))) return;
      downloaded = true;
      onDownload(file);
    },
    'download'
  );
  action(
    'retry',
    '重试失败项',
    'nsfr-surface nsfr-retry',
    async () => {
      await engine.retry(number(interval.el));
      downloaded = false;
    },
    'retry'
  );
  action(
    'resume',
    '继续找回',
    'nsfr-green',
    async () => {
      await engine.resume(number(interval.el));
      downloaded = false;
    },
    'play'
  );
  action('previous', '导出可用存档', 'nsfr-surface', async () => {
    const scope = win.location.origin + '|' + getAccount();
    for (const source of ['head', true]) {
      let file;
      try {
        file = await engine.exportFile(source);
        pmValidateFile(file, scope);
      } catch (e) {
        if (e.identity || source === true || disposed) throw e;
        continue;
      }
      if (!disposed && scope === win.location.origin + '|' + getAccount())
        await save(file, 'recovery-' + (source === true ? 'previous' : 'current'));
      return;
    }
  });
  function render(state) {
    if (disposed) return;
    if (state.storageError || state.task?.id !== current.task?.id) {
      closeDetails();
      draft = false;
      downloaded = false;
      edited = false;
    }
    if (
      historyOpen &&
      (state.running || state.elsewhere || state.task?.revision !== current.task?.revision)
    )
      closeDetails();
    if (state.running || state.elsewhere) {
      draft = false;
      edited = false;
    }
    current = state;
    const broken = !!state.storageError,
      t = broken ? null : state.task,
      active = state.running || state.pausing || state.elsewhere,
      ready = !t || draft,
      complete = t && ['completed', 'ended'].includes(t.status);
    const checked = t?.checked || 0,
      total = t ? recoveryTotal(t) : 0,
      percent = total ? Math.min(checked < total ? 99.9 : 100, (checked / total) * 100) : 0,
      failed = recoveryFailureCount(t);
    const retryAt = Math.max(state.retryAt || 0, t?.retryAt || 0);
    const cooling = !active && retryAt > Date.now();
    const interrupted = !active && t?.status === 'running',
      waiting = !active && t?.status === 'needs-retry',
      canRetry = canRetryRecovery(t);
    const name = broken
      ? '存储异常'
      : ready
      ? '未开始'
      : state.pausing
      ? '正在暂停'
      : active && t.autoRetrying
      ? '正在补查'
      : active && t.retrying
      ? '正在重试'
      : active
      ? '找回中'
      : t.status === 'ended'
      ? '本轮已结束'
      : complete
      ? downloaded
        ? '已发起下载'
        : '找回完成'
      : cooling
      ? '限流冷却'
      : interrupted
      ? '断点待续'
      : waiting
      ? canRetry
        ? '有待重试项'
        : '重试已用尽'
      : '已暂停';
    win.clearTimeout(coolTimer);
    if (cooling)
      coolTimer = win.setTimeout(() => render(current), Math.min(60000, retryAt - Date.now() + 50));
    drawer.dataset.tone = broken
      ? 'amber'
      : ready
      ? 'paused'
      : active || complete
      ? 'running'
      : cooling || interrupted || waiting
      ? 'amber'
      : 'paused';
    setText(pill, name);
    interval.el.disabled = !!active;
    start.el.disabled = end.el.disabled = refresh.disabled = !!active;
    if (t && !draft && !edited && doc.activeElement !== interval.el)
      interval.el.value = String(t.intervalSeconds);
    if (t && !draft) {
      start.el.value = String(t.startUid);
      end.el.value = String(t.endUid);
    }
    leading.className =
      'nsfr-leading' +
      (broken || (!ready && !complete) ? ' has-dot' : '') +
      (active && !state.pausing ? ' is-running' : '');
    const check = !ready && complete && (downloaded || t.status === 'ended');
    if (check && !leading.firstChild) leading.append(icon('check'));
    if (!check && leading.firstChild) leading.replaceChildren();
    const percentage = percent.toFixed(1) + '%';
    setText(
      label,
      ready && !broken
        ? '一键找回私信'
        : ['找回中', '已暂停'].includes(name)
        ? name + ' · ' + percentage
        : name
    );
    setup.hidden = broken || !ready;
    progress.hidden = ready;
    if (ready) {
      if (interval.wrap.parentElement !== setup) setup.insertBefore(interval.wrap, estimate);
      setText(interval.caption, '请求间隔');
      setText(unit, '秒/次');
      updateEstimate();
    } else {
      if (interval.wrap.parentElement !== stats) stats.append(interval.wrap);
      setText(interval.caption, '间隔');
      setText(unit, '秒');
      setText(
        range,
        t.historyTargets
          ? '历史补查 · ' + total + ' 个 UID'
          : 'UID ' + t.startUid.toLocaleString() + '–' + t.endUid.toLocaleString()
      );
      const samples = active && !t.retrying && Array.isArray(t.recentMs) ? t.recentMs : [];
      const recent = samples.length ? samples.reduce((a, b) => a + b, 0) / samples.length / 1000 : 0;
      const per = Math.max(0, Number(interval.el.value), recent);
      eta.hidden =
        complete ||
        (active && t.retrying) ||
        checked >= total ||
        !Number.isFinite(per) ||
        !interval.el.value.trim();
      const [time, suffix] = duration(Math.max(0, total - checked) * per).split(' ');
      setText(prefix, active ? '预计还需约' : '继续后约');
      timeSlot(time, suffix);
      checkedSlot.dataset.reserve = total.toLocaleString();
      setText(checkedText, checked.toLocaleString());
      setText(denominator, checkedSlot.dataset.reserve);
      setText(pct, percentage);
      bar.setAttribute('aria-valuenow', String(percent));
      bar.setAttribute('aria-valuetext', checked + ' / ' + total);
      fill.style.width = percent + '%';
      setText(metrics[0], t.found);
      setText(metrics[1], t.messageCount);
      setText(metrics[2], failed);
      inspect.hidden = !failed;
      updateDetails(t);
    }
    const visible = {
      previous: !!state.storageError,
      start: ready && !state.storageError,
      pause: active && !state.elsewhere,
      resume: !active && !ready && !complete && !waiting,
      retry: !active && !ready && !complete && canRetry && !t.retrying && !cooling,
      history: !active && !ready,
      finish: !active && !ready && !complete,
      download: !active && !ready,
      failures: !active && !ready && (failed > 0 || !!t.unchecked?.length),
      import: downloaded && !!importTarget && !active && !ready,
      new: !active && !ready,
      cancel: !!t && draft,
    };
    for (const [key, b] of Object.entries(buttons)) {
      b.hidden = !visible[key];
      b.disabled = pending && key !== 'pause';
    }
    more.hidden = moreWrap.hidden = active || ready;
    more.disabled = pending;
    if (more.hidden || !opened) showMenu(false);
    buttons.start.disabled = buttons.resume.disabled = pending || cooling;
    buttons.pause.disabled = !!state.pausing;
    setText(
      buttons.resume.lastChild,
      t?.retrying ? (t.autoRetrying ? '继续补查' : '继续重试') : '继续找回'
    );
    setText(buttons.pause.lastChild, state.pausing ? '正在暂停' : '暂停');
    setText(
      buttons.download.lastChild,
      downloaded ? '再次下载' : complete ? '下载找回文件' : '下载已有'
    );
    buttons.download.className =
      'nsfr-button ' + (downloaded ? 'nsfr-gray' : complete ? 'nsfr-green' : 'nsfr-surface');
    const until = cooling
      ? new Date(retryAt).toLocaleTimeString('zh-CN', {
          hour12: false,
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
      : '';
    const note =
      state.storageError ||
      (cooling
        ? '请求受限，冷却至 ' + until
        : state.elsewhere
        ? '另一页面正在找回'
        : ready
        ? ''
        : active
        ? slow
          ? '浏览器后台降速，保持找回窗口可见可提高速度'
          : ''
        : downloaded
        ? importTarget
          ? '已发起下载，请选择导入'
          : '找回文件已下载'
        : complete
        ? '本轮找到 ' +
          t.found +
          ' 个会话，累计保存 ' +
          (state.archiveCount ?? t.found) +
          ' 个会话' +
          (failed ? '，' + failed + ' 个 UID 未获取' : '') +
          (importTarget ? '，请下载后导入。' : '。')
        : interrupted
        ? '上次找回已中断，可从已保存进度继续。'
        : waiting && !canRetry
        ? '重试次数已用完，已有记录可下载。'
        : '');
    setText(status, note);
    const phase = [name, t?.id, retryAt].join('|');
    if (phase !== errorPhase || active || cooling) actionError = '';
    errorPhase = phase;
    setText(
      error,
      actionError ||
        (!ready && !active && !cooling && !complete && t.status !== 'cooldown' && t.error) ||
        ''
    );
    if (t?.lastCheckedUid && t.lastCheckedUid !== logged) {
      logged = t.lastCheckedUid;
      if (
        lastUpdate &&
        doc.hidden &&
        Date.now() - lastUpdate > Math.max(15000, Math.max(0, t.intervalSeconds) * 5000)
      )
        slow = true;
      lastUpdate = Date.now();
    }
  }
  function timeSlot(value, suffix) {
    etaSlot.dataset.reserve = suffix === '小时' ? '00.0' : '00';
    setText(timeText, value);
    setText(timeUnit, suffix);
  }
  toggle.addEventListener('click', () => {
    opened = !opened;
    drawer.hidden = !opened;
    showMenu(false);
    toggle.setAttribute('aria-expanded', String(opened));
    if (opened && !current.task && !current.storageError && !end.el.value) void execute(suggest);
  });
  let mounted = null,
    importTarget = null;
  function mount() {
    const list = doc.querySelector(
      '#nsk-frame .nsk-notification:not(.flow-message-dialog-background *) .talk-list'
    );
    const search = list?.parentElement.querySelector('.flow-pm-search'),
      io = search?.querySelector('.flow-pma-actions');
    const next =
      io?.querySelector('button[data-flow-pma-action="import"]:enabled:not([hidden])') || null;
    if (mounted && (!io || mounted !== search)) {
      mounted.classList.remove('nsfr-with-flow');
      mounted = null;
    }
    if (importTarget !== next) {
      importTarget = next;
      if (downloaded || ['completed', 'ended'].includes(current.task?.status)) render(current);
    }
    if (!list) return;
    if (search && io) {
      mounted = search;
      if (toggle.parentElement !== search) search.insertBefore(toggle, io);
      search.classList.add('nsfr-with-flow');
      toolbar.remove();
      if (root.parentElement !== search) search.append(root);
    } else {
      if (toggle.parentElement !== toolbar) toolbar.append(toggle);
      if (toolbar.nextElementSibling !== root || root.nextElementSibling !== list)
        list.before(toolbar, root);
    }
  }
  const observer = new win.MutationObserver(() => mount());
  observer.observe(doc.body, { childList: true, subtree: true });
  mount();
  render(current);
  return {
    render,
    mount,
    open: () => {
      if (!opened) toggle.click();
    },
    dispose: () => {
      disposed = true;
      closeDetails();
      closeArchiveParts(doc);
      suggestion++;
      win.clearTimeout(coolTimer);
      observer.disconnect();
      doc.removeEventListener('pointerdown', outside, true);
      doc.removeEventListener('focusin', outside, true);
      mounted?.classList.remove('nsfr-with-flow');
      root.remove();
      toggle.remove();
      toolbar.remove();
    },
  };
}
