import { pmId, pmClone, pmScope, pmResponse } from './shared/message-archive-core.mjs';
import { storageFailure } from './shared/backup-limits.mjs';
import { pmRequestQueue } from './shared/message-request-queue.mjs';
import { recoveryLocks } from './locks.mjs';

export const recoveryFailureCount = (task) =>
  (task?.failed || []).reduce((n, r) => n + r.end - r.start + 1, 0);
function failedAt(task, uid) {
  return task.failed.find((r) => r.start <= uid && uid <= r.end);
}
function replaceFailure(rows, uid, failure) {
  const out = [];
  for (const r of rows) {
    if (uid < r.start || uid > r.end) out.push(r);
    else {
      if (r.start < uid) out.push({ ...r, end: uid - 1 });
      if (r.end > uid) out.push({ ...r, start: uid + 1 });
    }
  }
  if (failure) {
    const { uid: ignored, ...rest } = failure;
    out.push({ ...rest, start: uid, end: uid });
  }
  out.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const r of out) {
    const p = merged.at(-1);
    if (
      p &&
      p.end + 1 === r.start &&
      p.kind === r.kind &&
      p.attempts === r.attempts &&
      p.message === r.message &&
      p.autoEligible === r.autoEligible
    )
      p.end = r.end;
    else merged.push(r);
  }
  return merged;
}
export const canRetryRecovery = (task) =>
  !!task && task.status !== 'ended' && task.failed.some((r) => r.attempts < 3);
function automatic(r) {
  return (
    r.kind === 'temporary' &&
    r.attempts === 1 &&
    (r.autoEligible === true ||
      (r.autoEligible === undefined && /^(?:请求失败（5\d\d）|私信请求超时)$/.test(r.message)))
  );
}
function* retryTargets(task, auto = false, after = 0) {
  for (const r of task.failed)
    if (auto ? automatic(r) : r.attempts < 3)
      for (let uid = Math.max(r.start, after + 1); uid <= r.end; uid++) yield uid;
}

function ranges(t) {
  return t.historyTargets || [{ start: t.startUid, end: t.endUid }];
}
export function recoveryTotal(t) {
  return ranges(t).reduce((count, r) => count + r.end - r.start + 1, 0);
}
function unchecked(t) {
  return ranges(t)
    .filter((r) => r.end > t.lastCheckedUid)
    .map((r) => [Math.max(r.start, t.lastCheckedUid + 1), r.end]);
}
function nextRangeStart(tasks) {
  const original = tasks.filter((t) => !t.historyTargets);
  const tails = original.flatMap(unchecked).sort((a, b) => a[0] - b[0]);
  // A retry covers only its explicit targets, never the span between them.
  if (tails.length) {
    const checked = tasks
      .flatMap((t) =>
        ranges(t)
          .filter((r) => r.start <= t.lastCheckedUid)
          .map((r) => [r.start, Math.min(r.end, t.lastCheckedUid)])
      )
      .sort((a, b) => a[0] - b[0]);
    let i = 0,
      through = 0;
    for (const [start, end] of tails) {
      let next = Math.max(start, through + 1);
      while (i < checked.length && checked[i][0] <= next) {
        through = Math.max(through, checked[i++][1]);
        next = Math.max(next, through + 1);
      }
      if (next <= end) return next;
    }
  }
  const latest = tasks.at(-1);
  return (original.at(-1)?.endUid ?? latest?.previousRangeEnd ?? latest?.endUid ?? 0) + 1;
}
function collectHistory(tasks) {
  let gaps = [];
  for (const t of tasks) {
    // Subtract only the checked portion of each sorted range, retaining unchecked gaps.
    const covered = ranges(t),
      left = [];
    let index = 0;
    for (const gap of gaps) {
      let start = gap.start;
      while (index < covered.length && covered[index].end < start) index++;
      for (let i = index; i < covered.length; i++) {
        const range = covered[i];
        if (start > t.lastCheckedUid || range.start > gap.end || range.start > t.lastCheckedUid) break;
        if (start < range.start) left.push({ ...gap, start, end: range.start - 1 });
        start = Math.min(range.end, t.lastCheckedUid) + 1;
        if (start > gap.end || start > t.lastCheckedUid) break;
      }
      if (start <= gap.end) left.push({ ...gap, start });
    }
    gaps = left.concat(t.failed).sort((a, b) => a.start - b.start);
  }
  const eligible = gaps.filter((r) => r.attempts < 3);
  return {
    tasks,
    gaps,
    nextRangeStart: nextRangeStart(tasks),
    remaining: recoveryFailureCount({ failed: gaps }),
    eligible,
    retryable: recoveryFailureCount({ failed: eligible }),
  };
}
const unavailable = 'Failed to get messages';
const notFound = new Set(['USER NOT FOUND', 'User not found', '用户不存在', '未找到该用户']);
function explicitAbsence(value) {
  return value?.success === false && Object.keys(value).length === 2 && notFound.has(value.message);
}
function recoveryQueue(win, options) {
  return pmRequestQueue(win, {
    ...options,
    fetcher: async (path, init) => {
      if (!path.startsWith('/api/account/getInfo/')) return win.fetch(path, init);
      const r = await win.fetch(path, {
        ...init,
        cache: 'no-store',
        headers: { Accept: 'application/json' },
      });
      if (r.status !== 429 && r.headers.get('cf-mitigated') === 'challenge')
        throw Object.assign(Error('返回了验证页面'), { challenge: true });
      // An HTTP status alone cannot establish that an account is absent.
      if (
        r.status === 404 &&
        /^application\/json(?:\s*;|$)/i.test(r.headers.get('content-type') || '')
      ) {
        const text = await r.text();
        if (text.length <= 4096) {
          let body;
          try {
            body = JSON.parse(text);
          } catch {
            return r;
          }
          if (explicitAbsence(body))
            return new (win.Response || Response)(text, {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
        }
      }
      if (r.ok && r.status !== 200) throw Error('用户资料状态异常');
      return r;
    },
  });
}

export function recoveryEndUid(html, win) {
  const doc = new win.DOMParser().parseFromString(html, 'text/html');
  const labels = [...doc.querySelectorAll('h1,h2,h3,h4,h5,b,strong,div,span')].filter(
    (e) =>
      /欢迎新用户/.test(e.textContent) &&
      e.textContent.length < 60 &&
      !e.querySelector('h1,h2,h3,h4,h5')
  );
  for (const label of labels) {
    let node = label;
    for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
      const links = [...node.querySelectorAll('a[href]')]
        .map((a) => {
          try {
            const u = new URL(a.getAttribute('href'), win.location.origin);
            return u.origin === win.location.origin && /^\/space\/([1-9]\d*)\/?$/.exec(u.pathname)?.[1];
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      if (links.length && links.length <= 20) {
        const ids = links.map(Number).filter(Number.isSafeInteger);
        if (ids.length === links.length) return Math.max(...ids);
      }
    }
  }
  throw Error('未能获取首页最新 UID，请重试或手动填写');
}
export function recoveryEngine(
  win,
  {
    store,
    getAccount,
    onChange = () => {},
    queueFactory = recoveryQueue,
    now = () => Date.now(),
    uuid = () => crypto.randomUUID(),
  } = {}
) {
  let account = null,
    scope = null,
    queue = null,
    task = null,
    running = false,
    pausing = false,
    controller = null,
    runPromise = null,
    disposed = false,
    serial = 0;
  let elsewhere = false,
    opening = false,
    refreshSerial = 0,
    archiveCount = 0,
    run = null;
  const locks = recoveryLocks(win, () => {
    serial++;
    pausing = true;
    controller?.abort();
  });
  const timestamp = () => new Date(now()).toISOString();
  function paused(t, reason, retryAt = null) {
    t.status = retryAt ? 'cooldown' : 'paused';
    t.pausedAt = timestamp();
    t.pauseReason = reason;
    t.retryAt = retryAt;
  }
  const state = () => ({
    archiveCount,
    task: task && pmClone(task),
    running,
    pausing,
    scope,
    elsewhere,
    retryAt: Math.max(task?.retryAt || 0, queue?.clock().until || 0),
  });
  const show = () => {
    if (!disposed) onChange(state());
  };
  const identity = () => {
    locks.check();
    if (disposed || String(getAccount() || '') !== account)
      throw Object.assign(Error('登录账号已变化，任务已暂停'), { identity: true });
  };
  function checkTask(t) {
    if (
      !t ||
      typeof t.id !== 'string' ||
      ![t.startUid, t.endUid, t.lastCheckedUid].every(Number.isSafeInteger) ||
      t.startUid < 1 ||
      t.endUid < t.startUid ||
      t.lastCheckedUid < t.startUid - 1 ||
      t.lastCheckedUid > t.endUid ||
      !Number.isFinite(t.intervalSeconds) ||
      !Array.isArray(t.failed)
    )
      throw Error('任务断点无效，请保留存储');
    if (t.historyTargets !== undefined) {
      const rows = t.historyTargets;
      if (
        !Array.isArray(rows) ||
        !rows.length ||
        rows[0]?.start !== t.startUid ||
        rows.at(-1)?.end !== t.endUid ||
        rows.some(
          (r, i) =>
            !Number.isSafeInteger(r?.start) ||
            !Number.isSafeInteger(r.end) ||
            r.start > r.end ||
            (i && r.start <= rows[i - 1].end) ||
            ![1, 2].includes(r.attempts)
        )
      )
        throw Error('历史补查范围无效，请保留存储');
    }
    if (
      t.retryAfterUid != null &&
      (!Number.isSafeInteger(t.retryAfterUid) ||
        t.retryAfterUid < 0 ||
        t.retryAfterUid > t.lastCheckedUid)
    )
      throw Error('重试断点无效，请保留存储');
    if (
      t.lastCheckedUid === t.endUid &&
      !t.retrying &&
      ['paused', 'cooldown'].includes(t.status) &&
      t.failed.length &&
      !t.failed.some(automatic)
    )
      return { ...t, status: 'needs-retry' };
    // An unfinished range remains resumable after a retry.
    if (t.lastCheckedUid < t.endUid && ['completed', 'needs-retry'].includes(t.status))
      return { ...t, status: 'paused' };
    return t;
  }
  async function refresh() {
    if (disposed || running || opening) return state();
    const epoch = ++refreshSerial;
    identity();
    const m = await store.meta(scope);
    const saved = m.activeTaskId ? checkTask(m.tasks.find((t) => t.id === m.activeTaskId)) : null;
    const held =
      saved?.status === 'running' &&
      (await locks.request(
        'flow-private-message-scan-v1:' + scope,
        { ifAvailable: true },
        (lock) => !lock
      ));
    if (disposed || running || opening || epoch !== refreshSerial) return state();
    identity();
    archiveCount = m.entries.length;
    task = saved;
    elsewhere = !!held;
    show();
    return state();
  }
  async function init() {
    if (running || opening) return state();
    const uid = getAccount();
    if (!uid) throw Error('请先登录 NodeSeek');
    account = pmId(uid);
    scope = pmScope(win.location.origin, account);
    queue = queueFactory(win, { account });
    return refresh();
  }
  async function endUid() {
    identity();
    const html = await queue.read('/', { raw: true });
    identity();
    const end = recoveryEndUid(html, win);
    if (end < Number(account)) throw Error('首页 UID 小于当前账号，请核对范围');
    return { uid: end, at: new Date(now()).toISOString(), source: 'homepage-new-members' };
  }
  async function checkLogin(signal) {
    identity();
    const body = await queue.read('/api/notification/message/list', { signal });
    identity();
    if (body?.success !== true || !Array.isArray(body.msgArray))
      throw Object.assign(Error('无法核实登录状态'), { identity: true });
    for (const row of body.msgArray)
      if (String(row.sender_id) !== account && String(row.receiver_id) !== account)
        throw Object.assign(Error('登录账号与会话归属不一致'), { identity: true });
    return body.msgArray.map((row) =>
      String(row.sender_id) === account ? String(row.receiver_id) : String(row.sender_id)
    );
  }
  async function commit(next, response, previous) {
    const revision = (next.revision || 0) + 1;
    const at = now();
    next.savedAt = new Date(at).toISOString();
    if (run) next.elapsedMs = run.elapsed + Math.max(0, at - run.start);
    const result = await store.commit(scope, { ...next, revision }, response, previous, run?.token);
    archiveCount = result?.entries?.length ?? result?.entryCount ?? archiveCount;
    next.revision = revision;
  }
  async function persist(response) {
    identity();
    await commit(task, response);
    identity();
    show();
  }
  async function missingAccount(uid, signal) {
    identity();
    const value = await queue.read('/api/account/getInfo/' + uid + '?readme=1', {
      signal,
      intervalMs: Math.max(0, task.intervalSeconds * 1000),
    });
    identity();
    return value?.success === false && (Object.keys(value).length === 1 || explicitAbsence(value));
  }
  async function start({ startUid, endUid, intervalSeconds = 2, source = null }) {
    if (running || pausing || opening) throw Error('请先暂停当前任务');
    identity();
    if (
      !Number.isSafeInteger(startUid) ||
      !Number.isSafeInteger(endUid) ||
      startUid < 1 ||
      endUid < startUid
    )
      throw Error('请输入有效的起止 UID');
    if (!Number.isFinite(intervalSeconds)) throw Error('请输入有效间隔');
    const candidate = {
      id: uuid(),
      version: 1,
      startUid,
      endUid,
      intervalSeconds,
      lastCheckedUid: startUid - 1,
      checked: 0,
      found: 0,
      messageCount: 0,
      failed: [],
      status: 'paused',
      createdAt: new Date(now()).toISOString(),
      source,
      activeMs: 0,
      attempts: 0,
    };
    return resume(intervalSeconds, { candidate });
  }
  async function history() {
    identity();
    const m = await store.meta(scope);
    identity();
    if (m.activeTaskId !== task?.id) throw Error('任务已变化，请刷新');
    const tasks = m.tasks.map(checkTask);
    for (const t of tasks) {
      if (
        t.failed.some(
          (r, i) =>
            !Number.isSafeInteger(r?.start) ||
            !Number.isSafeInteger(r.end) ||
            r.start < t.startUid ||
            r.end > t.lastCheckedUid ||
            r.start > r.end ||
            (i && r.start <= t.failed[i - 1].end) ||
            !Number.isInteger(r.attempts) ||
            r.attempts < 1
        )
      )
        throw Error('历史任务的未获取清单无效，请保留存储');
    }
    return collectHistory(tasks);
  }
  async function retryHistory(seconds = task?.intervalSeconds) {
    if (!task || !['completed', 'ended'].includes(task.status)) throw Error('请先完成或结束当前任务');
    const currentId = task.id;
    const { eligible, nextRangeStart } = await history();
    if (task?.id !== currentId) throw Error('任务已变化，请刷新');
    if (!eligible.length) throw Error('暂无可补查项');
    return resume(seconds, {
      candidate: {
        id: uuid(),
        version: 1,
        startUid: eligible[0].start,
        endUid: eligible.at(-1).end,
        lastCheckedUid: eligible[0].start - 1,
        historyTargets: eligible,
        previousRangeEnd: nextRangeStart - 1,
        checked: 0,
        found: 0,
        messageCount: 0,
        failed: [],
        status: 'paused',
        intervalSeconds: seconds,
        createdAt: timestamp(),
        activeMs: 0,
        attempts: 0,
      },
    });
  }
  async function resume(
    intervalSeconds = task?.intervalSeconds,
    { retry = false, candidate = null } = {}
  ) {
    if (running || pausing || opening) throw Error('已有找回任务运行中');
    identity();
    checkTask(candidate || task);
    if (!Number.isFinite(intervalSeconds)) throw Error('请输入有效间隔');
    if (!candidate && (task.status === 'ended' || (task.status === 'completed' && !retry)))
      throw Error('请新建范围');
    if (retry && !canRetryRecovery(task)) throw Error('没有可重试的项目');
    if (state().retryAt > now()) throw Error('限流冷却尚未结束');
    opening = true;
    refreshSerial++;
    controller = new win.AbortController();
    const token = ++serial;
    pausing = false;
    let startedResolve, startedReject;
    const started = new Promise((ok, fail) => {
      startedResolve = ok;
      startedReject = fail;
    });
    runPromise = locks
      .request('flow-private-message-scan-v1:' + scope, { ifAvailable: true }, async (lock) => {
        if (!lock) {
          opening = false;
          controller = null;
          startedReject(Error('另一个页面正在找回'));
          return;
        }
        let writing = false;
        try {
          identity();
          const m = await store.meta(scope);
          if ((m.activeTaskId || null) !== (task?.id || null))
            throw Error('任务已在其他页面变化，请刷新');
          const saved = m.activeTaskId ? checkTask(m.tasks.find((t) => t.id === m.activeTaskId)) : null;
          if (saved && (saved.revision || 0) !== (task.revision || 0))
            throw Error('任务已在其他页面更新，请刷新');
          if (saved && !candidate) {
            if (saved.status === 'ended' || (saved.status === 'completed' && !retry))
              throw Error('任务已结束，请刷新');
            if (retry && !canRetryRecovery(saved)) throw Error('没有可重试的项目');
          }
          await queue.setInterval(intervalSeconds);
          await checkLogin(controller.signal);
          if (token !== serial) throw Error('任务已变化');
          const base = candidate || saved;
          const continuing = !candidate && base.retrying === true;
          const manual = retry || (continuing && !base.autoRetrying);
          const automaticPass = continuing && base.autoRetrying && !retry;
          const next = {
            ...base,
            intervalSeconds,
            status: 'running',
            error: null,
            retryAt: null,
            recentMs: [],
            retrying: manual || automaticPass,
            autoRetrying: automaticPass,
            retryAfterUid: continuing && !retry ? base.retryAfterUid || 0 : 0,
          };
          if (!candidate) {
            next.resumedAt = timestamp();
            if (saved.status === 'running')
              next.interruptedCheckpoint = saved.savedAt || saved.updatedAt || saved.createdAt;
            if (saved.elapsedMs == null) next.estimatedElapsed = true;
          }
          run = { token: {}, start: now(), elapsed: base.elapsedMs ?? base.activeMs ?? 0 };
          const previous =
            candidate && saved && !['completed', 'ended'].includes(saved.status)
              ? { ...saved, unchecked: unchecked(saved) }
              : null;
          identity();
          await commit(next, null, previous);
          identity();
          task = next;
          elsewhere = false;
          opening = false;
          running = true;
          writing = true;
          show();
          startedResolve(state());
          let targets = task.retrying
            ? retryTargets(task, task.autoRetrying, task.retryAfterUid)
            : null;
          let businessFailures = 0,
            networkFailures = 0,
            lastError = null,
            hidden = win.document?.hidden,
            advancedAt = now();
          while (!pausing && token === serial) {
            identity();
            if (!targets && task.lastCheckedUid === task.endUid && task.failed.some(automatic)) {
              targets = retryTargets(task, true);
              task.retrying = true;
              task.autoRetrying = true;
              await persist();
              continue;
            }
            const range = targets
              ? null
              : task.historyTargets?.find((r) => r.end > task.lastCheckedUid);
            const uid = targets
              ? targets.next().value
              : Math.max(task.lastCheckedUid + 1, range?.start || 0);
            if (uid === undefined || uid > task.endUid) break;
            const began = now();
            let response = null,
              failure = null,
              missing = false,
              readingMessages = false;
            const existing = failedAt(task, uid) || range;
            try {
              const verifyFirst =
                existing?.kind === 'business-unresolved' && existing.message === unavailable;
              if (verifyFirst) missing = await missingAccount(uid, controller.signal);
              if (!missing && String(uid) !== account) {
                readingMessages = true;
                response = await queue.read('/api/notification/message/with/' + uid, {
                  signal: controller.signal,
                  intervalMs: Math.max(0, task.intervalSeconds * 1000),
                });
                readingMessages = false;
                identity();
                if (response?.success !== true) {
                  if (!verifyFirst && response?.success === false && response.message === unavailable)
                    missing = await missingAccount(uid, controller.signal);
                  if (!missing) {
                    failure = {
                      uid,
                      kind: 'business-unresolved',
                      message: String(response?.message || '获取失败').slice(0, 160),
                      attempts: (existing?.attempts || 0) + 1,
                    };
                    businessFailures = failure.message === lastError ? businessFailures + 1 : 1;
                    lastError = failure.message;
                  }
                  networkFailures = 0;
                  response = null;
                } else {
                  pmResponse(response, account, String(uid));
                  businessFailures = 0;
                  networkFailures = 0;
                }
              }
              if (missing) {
                businessFailures = 0;
                networkFailures = 0;
              }
            } catch (error) {
              if (pausing || error.name === 'AbortError') break;
              response = null;
              if (
                error.clock ||
                error.identity ||
                error.challenge ||
                [401, 403, 429].includes(error.status)
              ) {
                paused(task, error.message, error.status === 429 ? error.retryAt : null);
                task.error = error.message;
                await persist();
                return;
              }
              businessFailures = 0;
              networkFailures++;
              failure = {
                uid,
                kind: 'temporary',
                message: error.message.slice(0, 160),
                attempts: (existing?.attempts || 0) + 1,
                autoEligible:
                  readingMessages &&
                  (error.network === true || (error.status >= 500 && error.status < 600)),
              };
              if (networkFailures >= 3 && !targets) {
                task.error = '连续请求失败，已保留断点';
                paused(task, task.error);
                await persist();
                return;
              }
            }
            if (pausing) break;
            const next = pmClone(task);
            next.attempts++;
            next.activeMs += Math.max(0, now() - began);
            next.failed = replaceFailure(next.failed, uid, failure);
            if (missing) next.missingCount = (next.missingCount || 0) + 1;
            if (targets) next.retryAfterUid = uid;
            else {
              next.lastCheckedUid = uid;
              next.checked = task.historyTargets ? task.checked + 1 : uid - next.startUid + 1;
            }
            if (response?.msgArray.length) {
              next.found++;
              next.messageCount += response.msgArray.length;
            }
            if (!targets) {
              if (hidden !== win.document?.hidden) {
                hidden = win.document?.hidden;
                next.recentMs = [];
              } else if (String(uid) !== account)
                next.recentMs = [...next.recentMs.slice(-11), Math.max(0, now() - advancedAt)];
              advancedAt = now();
            }
            const halt =
              networkFailures >= 3 || businessFailures >= (lastError === unavailable ? 8 : 3);
            if (halt) {
              next.error =
                networkFailures >= 3
                  ? '连续请求失败，已保留断点'
                  : '连续返回相同错误，已暂停并保留断点';
              paused(next, next.error);
            }
            next.updatedAt = new Date(now()).toISOString();
            identity();
            await commit(next, response?.msgArray.length ? response : null);
            task = next;
            identity();
            show();
            if (halt) return;
          }
          if (pausing) paused(task, '手动暂停');
          else {
            task.autoRetrying = false;
            task.retrying = false;
            delete task.retryAfterUid;
            if (task.lastCheckedUid < task.endUid) paused(task, '本轮重试结束');
            else if (task.failed.length) task.status = 'needs-retry';
            else {
              task.status = 'completed';
              task.completedAt = timestamp();
            }
          }
          await persist();
        } catch (error) {
          error = storageFailure(error);
          // Publication may have succeeded even if the final read failed.
          if (!disposed && String(getAccount()) === account && (writing || error.status === 429)) {
            try {
              const latest = await store.meta(scope);
              const saved = latest.tasks.find((t) => t.id === latest.activeTaskId);
              if (
                saved &&
                (!candidate || writing || saved.id === candidate.id) &&
                (saved.id === task?.id || saved.id === candidate?.id)
              ) {
                task = { ...saved, error: error.message };
                if (error.status === 429) {
                  if (retry && !writing) {
                    task.retrying = true;
                    task.autoRetrying = false;
                    task.retryAfterUid = 0;
                  }
                  paused(task, error.message, error.retryAt);
                } else if (saved.status === 'running') paused(task, error.message);
                identity();
                await commit(task);
              }
            } catch (e) {
              if (task) {
                const failure = error.code === 'storage_full' ? error : storageFailure(e);
                task.error =
                  failure.code === 'storage_full' ? failure.message : '存储异常，请重新读取断点';
              }
            }
          }
          startedReject(error);
        } finally {
          run = null;
          try {
            await queue.release?.();
          } catch {}
          opening = false;
          running = false;
          pausing = false;
          controller = null;
          show();
        }
      })
      .catch((error) => {
        opening = false;
        running = false;
        pausing = false;
        startedReject(error);
        if (task) task.error = error.message;
        show();
      });
    return started;
  }
  async function pause() {
    if (!running) return;
    pausing = true;
    controller?.abort();
    show();
    await runPromise;
  }
  async function finish() {
    if (running || pausing || opening) throw Error('请先暂停');
    identity();
    await locks.request(
      'flow-private-message-scan-v1:' + scope,
      { ifAvailable: true },
      async (lock) => {
        if (!lock) throw Error('另一个页面正在找回');
        const m = await store.meta(scope);
        identity();
        if (m.activeTaskId !== task.id) throw Error('任务已在其他页面变化，请刷新');
        const saved = checkTask(m.tasks.find((t) => t.id === task.id));
        if (
          (saved.revision || 0) !== (task.revision || 0) ||
          ['completed', 'ended'].includes(saved.status)
        )
          throw Error('任务已更新或结束，请刷新');
        const next = {
          ...saved,
          status: 'ended',
          endedAt: timestamp(),
          retrying: false,
          autoRetrying: false,
          unchecked: unchecked(saved),
        };
        await commit(next);
        task = next;
        show();
      }
    );
  }
  return {
    init,
    state,
    refresh,
    start,
    resume,
    pause,
    endUid,
    finish,
    history,
    retryHistory,
    exportFile: async (previous = false) => {
      identity();
      const file = await store.file(scope, previous);
      identity();
      return file;
    },
    retry: (seconds) => resume(seconds, { retry: true }),
    dispose: () => {
      disposed = true;
      serial++;
      pausing = true;
      controller?.abort();
    },
  };
}
