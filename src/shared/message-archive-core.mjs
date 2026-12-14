import { pmCanonicalValue } from './message-archive-value.mjs';
export const PM_FORMAT = 'nodeseek-flow-private-messages';

export const pmClone = (value) => structuredClone(value);
export function pmId(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1) throw Error('私信 ID 无效');
    return String(value);
  }
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/.test(value)) throw Error('私信 ID 无效');
  return value;
}
export function pmScope(site, account) {
  if (!['https://www.nodeseek.com', 'https://nodeseek.com'].includes(site))
    throw Error('私信站点不匹配');
  return site + '|' + pmId(account);
}
export const pmCanonical = pmCanonicalValue;
export function pmResponse(raw, account, peer) {
  account = pmId(account);
  peer = pmId(peer);
  if (
    account === peer ||
    !raw ||
    raw.success !== true ||
    !Array.isArray(raw.msgArray) ||
    pmId(raw.talkTo?.member_id) !== peer ||
    typeof raw.talkTo.member_name !== 'string'
  )
    throw Error('私信会话结构或归属无效');
  const ids = new Set();
  for (const m of raw.msgArray) {
    const id = pmId(m?.id),
      sender = pmId(m.sender_id),
      receiver = pmId(m.receiver_id);
    if (
      ids.has(id) ||
      !((sender === account && receiver === peer) || (sender === peer && receiver === account)) ||
      typeof m.content !== 'string' ||
      typeof m.created_at !== 'string' ||
      !['boolean', 'number'].includes(typeof m.is_markdown) ||
      ![true, false, 0, 1].includes(m.is_markdown) ||
      ![true, false, 0, 1].includes(m.viewed)
    )
      throw Error('私信消息结构或归属无效');
    ids.add(id);
  }
  return raw;
}
export function pmTime(value) {
  return typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    Number.isFinite(Date.parse(value))
    ? Date.parse(value)
    : null;
}
export function pmSort(rows) {
  return rows
    .map((m, i) => ({ m, i, t: pmTime(m.created_at) }))
    .sort((a, b) => {
      if (a.t === null || b.t === null) return a.t === b.t ? a.i - b.i : a.t === null ? -1 : 1;
      if (a.t !== b.t) return a.t - b.t;
      const x = BigInt(pmId(a.m.id)),
        y = BigInt(pmId(b.m.id));
      return x < y ? -1 : x > y ? 1 : a.i - b.i;
    })
    .map((x) => x.m);
}
const pmCore = (m) => [
  pmId(m.id),
  pmId(m.sender_id),
  pmId(m.receiver_id),
  m.content,
  m.created_at,
  !!m.is_markdown,
];
export const pmSameContent = (a, b) => pmCanonical(pmCore(a)) === pmCanonical(pmCore(b));
export function pmMerge(
  previous,
  incoming,
  account,
  { live = false, recovered = false, now = new Date().toISOString() } = {}
) {
  const peer = pmId(incoming.talkTo?.member_id);
  pmResponse(incoming, account, peer);
  const out = previous
    ? pmClone(previous)
    : {
        peerUid: peer,
        response: { ...pmClone(incoming), msgArray: [] },
        firstSeen: now,
        opened: !recovered,
        recovered,
        versions: {},
        conflicts: [],
        coverage: { history: 'unknown', observedLimit: 100 },
      };
  pmResponse(out.response, account, peer);
  out.versions ??= {};
  out.conflicts ??= [];
  const map = new Map(out.response.msgArray.map((m) => [pmId(m.id), m]));
  let added = 0,
    duplicates = 0,
    changed = 0,
    conflicts = 0,
    statusUpdates = 0;
  const version = (id, m) => {
    const list = (out.versions[id] ??= []);
    if (!list.some((v) => pmCanonical(v) === pmCanonical(m))) list.push(pmClone(m));
  };
  for (const incomingMessage of incoming.msgArray) {
    const id = pmId(incomingMessage.id),
      old = map.get(id),
      message = pmClone(incomingMessage);
    if (!old) {
      map.set(id, message);
      added++;
      continue;
    }
    if (pmCanonical(old) === pmCanonical(message)) {
      duplicates++;
      continue;
    }
    version(id, old);
    version(id, message);
    if (!pmSameContent(old, message)) {
      if (!out.conflicts.some((c) => c.id === id && pmCanonical(c.incoming) === pmCanonical(message)))
        out.conflicts.push({
          id,
          local: pmClone(old),
          incoming: message,
          observedAt: now,
          resolved: live ? 'live-observation' : null,
        });
      if (live) {
        map.set(id, message);
        changed++;
      } else conflicts++;
    } else {
      duplicates++;
      const next = live ? { ...old, ...message } : { ...message, ...old };
      if (!live && !old.viewed && message.viewed) next.viewed = message.viewed;
      if (!!next.viewed !== !!old.viewed) statusUpdates++;
      if (pmCanonical(old) !== pmCanonical(next)) {
        map.set(id, next);
        changed++;
      }
    }
  }
  const beforeMetadata = { ...out.response };
  delete beforeMetadata.msgArray;
  const nextMetadata = { ...incoming };
  delete nextMetadata.msgArray;
  if (pmCanonical(beforeMetadata) !== pmCanonical(nextMetadata)) {
    const keep = live ? beforeMetadata : nextMetadata;
    out.responseVersions ??= [];
    if (!out.responseVersions.some((v) => pmCanonical(v) === pmCanonical(keep)))
      out.responseVersions.push(pmClone(keep));
    const [base, preferred] = live ? [beforeMetadata, nextMetadata] : [nextMetadata, beforeMetadata];
    out.response = pmClone({ ...base, ...preferred, talkTo: { ...base.talkTo, ...preferred.talkTo } });
  }
  out.response.msgArray = pmSort([...map.values()]);
  out.coverage = {
    ...out.coverage,
    history: 'unknown',
    observedLimit: 100,
    lastResponseCount: incoming.msgArray.length,
    mayBeTruncated: !!out.coverage?.mayBeTruncated || incoming.msgArray.length >= 100,
  };
  if (added || changed || !previous || out.conflicts.length !== (previous.conflicts?.length || 0))
    out.updatedAt = now;
  return { conversation: out, added, duplicates, changed, conflicts, statusUpdates };
}
export function pmFileName(source, date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const day = date.getFullYear() + pad(date.getMonth() + 1) + pad(date.getDate());
  const time = pad(date.getHours()) + pad(date.getMinutes()) + pad(date.getSeconds());
  return 'nodeseek-private-' + source + '-' + day + '-' + time + '.json';
}
export function pmArchiveFile({
  site,
  account,
  conversations = [],
  tasks = [],
  seenNative = [],
  producer = 'flow',
  exportedAt = new Date().toISOString(),
}) {
  const result = {
    format: PM_FORMAT,
    schemaVersion: 1,
    site,
    account: pmId(account),
    producer,
    exportedAt,
    conversations: pmClone(conversations),
    tasks: pmClone(tasks),
    seenNative: [...seenNative],
  };
  pmValidateFile(result);
  return result;
}
export function pmValidateFile(file, expectedScope) {
  if (
    !file ||
    file.format !== PM_FORMAT ||
    file.schemaVersion !== 1 ||
    typeof file.exportedAt !== 'string' ||
    !Array.isArray(file.conversations) ||
    !Array.isArray(file.tasks) ||
    !Array.isArray(file.seenNative)
  )
    throw Error('私信文件格式或版本不受支持');
  const scope = pmScope(file.site, file.account);
  if (expectedScope && scope !== expectedScope) throw Error('私信文件不属于当前账号');
  const peers = new Set();
  for (const c of file.conversations) {
    const peer = pmId(c?.peerUid);
    if (
      peers.has(peer) ||
      typeof c.opened !== 'boolean' ||
      typeof c.recovered !== 'boolean' ||
      (c.pendingRecovery !== undefined &&
        (typeof c.pendingRecovery !== 'boolean' || (c.pendingRecovery && (c.opened || c.recovered))))
    )
      throw Error('会话来源数据无效');
    peers.add(peer);
    pmResponse(c.response, file.account, peer);
    for (const [id, versions] of Object.entries(c.versions || {})) {
      pmId(id);
      if (!Array.isArray(versions)) throw Error('消息版本无效');
      for (const m of versions) {
        if (pmId(m.id) !== id) throw Error('消息版本归属无效');
        pmResponse({ ...c.response, msgArray: [m] }, file.account, peer);
      }
    }
    if (!Array.isArray(c.conflicts || [])) throw Error('消息冲突记录无效');
    for (const x of c.conflicts || []) {
      if (pmId(x.id) !== pmId(x.local?.id) || pmId(x.id) !== pmId(x.incoming?.id))
        throw Error('冲突消息 ID 无效');
      pmResponse({ ...c.response, msgArray: [x.local] }, file.account, peer);
      pmResponse({ ...c.response, msgArray: [x.incoming] }, file.account, peer);
    }
  }
  file.seenNative.forEach(pmId);
  return file;
}
