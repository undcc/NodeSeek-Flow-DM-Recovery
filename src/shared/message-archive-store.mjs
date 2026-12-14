import { pmId, pmScope, pmClone, pmTime, pmMerge, pmArchiveFile } from './message-archive-core.mjs';
import { storageFailure } from './backup-limits.mjs';
function sameValue(a, b) {
  if (a === b) return true;
  if (
    !a ||
    !b ||
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    Array.isArray(a) !== Array.isArray(b)
  )
    return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameValue(a[k], b[k]))
  );
}
export function messageArchiveStore(
  db,
  {
    now = () => new Date().toISOString(),
    producer = 'recovery',
    locks = globalThis.navigator?.locks,
  } = {}
) {
  let tail = Promise.resolve();
  const serial = (fn) => {
    const next = tail.then(() => (locks ? locks.request('flow-private-message-store-v1', fn) : fn()));
    tail = next.catch(() => {});
    return next.catch((error) => {
      throw storageFailure(error);
    });
  };
  const metaKey = (scope) => 'account:' + scope,
    bodyKey = (scope, peer) => 'conversation:' + scope + ':' + peer;
  const many = (keys) => (db.getMany ? db.getMany(keys) : Promise.all(keys.map((key) => db.get(key))));
  const compact = producer === 'recovery' && db.checkpoint && db.saveCheckpoint;
  function directory(raw) {
    if (
      raw?.version !== 1 ||
      !Array.isArray(raw.entries) ||
      !Array.isArray(raw.tasks) ||
      !Array.isArray(raw.seenNative)
    )
      throw Error('私信目录格式不受支持');
    return raw;
  }
  async function meta(scope) {
    const raw = await db.get(metaKey(scope)),
      cursor = compact ? await db.checkpoint(scope) : null;
    if (raw === undefined) {
      if (cursor || (db.keys && (await db.keys('conversation:' + scope + ':')).length))
        throw Error('私信目录缺失，请保留数据');
      return { version: 1, revision: 0, entries: [], seenNative: [], tasks: [] };
    }
    const m = directory(raw);
    if (
      cursor !== null &&
      cursor !== undefined &&
      (!Number.isSafeInteger(cursor.revision) || cursor.scope !== scope || !cursor.task)
    )
      throw Error('任务断点无效，请保留存储');
    if (cursor && cursor.revision > m.revision) {
      const index = m.tasks.findIndex((t) => t.id === m.activeTaskId);
      if (
        index < 0 ||
        cursor.scope !== scope ||
        cursor.task?.id !== m.activeTaskId ||
        cursor.task.lastCheckedUid < m.tasks[index].lastCheckedUid
      )
        throw Error('断点与私信目录不一致，请保留数据');
      m.tasks[index] = cursor.task;
      m.revision = cursor.revision;
    }
    return m;
  }
  function consistent(c, row) {
    if (
      !c ||
      !row ||
      pmId(c.peerUid) !== pmId(row.uid) ||
      c.response?.msgArray?.length !== row.messageCount
    )
      throw Error('私信正文缺失或与目录不一致，请保留数据');
    return c;
  }
  async function file(scope, previous = false) {
    const [site, account] = scope.split('|');
    pmScope(site, account);
    const headOnly = previous === 'head' && compact;
    if (previous && !headOnly && !db.previous) throw Error('没有可读取的上一份清单');
    const m = headOnly
      ? directory(await db.get(metaKey(scope)))
      : previous
      ? directory((await db.previous([metaKey(scope)]))[0])
      : await meta(scope);
    const keys = m.entries.map((row) => bodyKey(scope, row.uid));
    const rows = await (previous && !headOnly ? db.previous(keys) : many(keys));
    const conversations = m.entries.map((row, i) => consistent(rows[i], row));
    return pmArchiveFile({
      site,
      account,
      conversations,
      tasks: m.tasks,
      seenNative: m.seenNative,
      producer,
      exportedAt: now(),
    });
  }
  const encoder = new TextEncoder(),
    size = (value) => encoder.encode(JSON.stringify(value)).length;
  function entry(c) {
    const messages = c.response.msgArray,
      last = messages.at(-1);
    return {
      uid: pmId(c.peerUid),
      bytes: size(c),
      bodyVersion: crypto.randomUUID(),
      name: c.response.talkTo.member_name,
      avatar: '',
      lastMessage: pmTime(last?.created_at) || 0,
      messageCount: messages.length,
      opened: c.opened,
      recovered: c.recovered,
      ...(c.pendingRecovery ? { pendingRecovery: true } : {}),
      firstSeen: c.firstSeen,
      excerpt: last?.content || '',
      coverage: c.coverage,
    };
  }
  function updateTask(m, task) {
    const index = m.tasks.findIndex((t) => t.id === task.id),
      saved = m.tasks[index];
    if (
      saved &&
      (saved.lastCheckedUid > task.lastCheckedUid ||
        saved.attempts > task.attempts ||
        (saved.revision || 0) > (task.revision || 0))
    )
      throw Error('任务进度已更新，请重新读取');
    const next = pmClone(task);
    if (index < 0) m.tasks.push(next);
    else m.tasks[index] = next;
    m.activeTaskId = task.id;
    return next;
  }
  let recent = null;
  async function taskCommit(scope, task, response, previous, token) {
    const cached = recent;
    recent = null;
    if (response) return capture(scope, response, { task });
    const reuse =
      compact &&
      token &&
      cached?.token === token &&
      cached.scope === scope &&
      !previous &&
      cached.cursor.task.id === task.id &&
      sameValue(await db.checkpoint(scope), cached.cursor);
    const m = reuse
      ? { activeTaskId: task.id, tasks: [cached.cursor.task], revision: cached.cursor.revision }
      : pmClone(await meta(scope));
    const same = m.activeTaskId === task.id;
    if (previous) {
      const prior = m.tasks.find((t) => t.id === previous.id);
      if (!prior || previous.id !== m.activeTaskId) throw Error('原任务已变化，请刷新');
      prior.status = 'ended';
      prior.endedAt = task.savedAt;
      prior.retrying = false;
      prior.autoRetrying = false;
      prior.revision = (prior.revision || 0) + 1;
      prior.unchecked =
        previous.unchecked ??
        (prior.lastCheckedUid < prior.endUid ? [[prior.lastCheckedUid + 1, prior.endUid]] : []);
    }
    const current = updateTask(m, task);
    m.revision++;
    if (compact && same && !previous) {
      const cursor = { scope, revision: m.revision, task: current };
      await db.saveCheckpoint(scope, cursor);
      if (token && current.status === 'running') {
        const entryCount = reuse ? cached.entryCount : m.entries.length;
        recent = { token, scope, cursor, entryCount };
        return { revision: m.revision, entryCount };
      }
      if (reuse) return { revision: m.revision, entryCount: cached.entryCount };
    } else await db.atomic([{ key: metaKey(scope), data: m }]);
    return m;
  }
  async function capture(scope, response, { task }) {
    const [site, account] = scope.split('|');
    const incoming = pmMerge(null, response, account, { now: now() }).conversation;
    pmArchiveFile({ site, account, conversations: [incoming] });
    const m = pmClone(await meta(scope));
    const peer = incoming.peerUid,
      key = bodyKey(scope, peer);
    const previous = await db.get(key);
    const index = m.entries.findIndex((row) => row.uid === peer);
    if (index !== -1) consistent(previous, m.entries[index]);
    else if (previous) throw Error('本地私信目录不完整，请保留数据');
    const writes = [];
    const fresh = previous?.coverage?.lastResponseCount !== incoming.response.msgArray.length;
    if (fresh || !sameValue(previous?.response, incoming.response)) {
      const next = pmMerge(previous, incoming.response, account, {
        live: true,
        now: now(),
      }).conversation;
      if ((previous || next.response.msgArray.length) && !sameValue(previous, next)) {
        if (index === -1) m.entries.push(entry(next));
        else m.entries[index] = entry(next);
        writes.push({ key, data: next });
      }
    }
    // Publish the cursor and the corresponding messages in one transaction.
    updateTask(m, task);
    m.revision++;
    writes.push({ key: metaKey(scope), data: m });
    await db.atomic(writes);
    return m;
  }
  return {
    file: (scope, previous = false) => serial(() => file(scope, previous)),
    meta: (scope) => serial(() => meta(scope)),
    commit: (...args) => serial(() => taskCommit(...args)),
  };
}
