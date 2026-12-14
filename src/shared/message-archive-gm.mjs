import { pmCanonicalValue, pmBlockEnd } from './message-archive-value.mjs';

export function messageArchiveGM(
  gm,
  { prefix = 'flow-private-messages-v1:', uuid = () => crypto.randomUUID() } = {}
) {
  let tail = Promise.resolve();
  const serial = (fn) => {
    const next = tail.then(fn);
    tail = next.catch(() => {});
    return next;
  };
  const get = (key) => gm.getValue(prefix + key);
  const set = (key, value) => gm.setValue(prefix + key, value);
  const isPart = (key) => typeof key === 'string' && /^block:[\w-]+:\d+$/.test(key);
  function validate(h) {
    if (h?.version !== 1 || !h.refs || typeof h.refs !== 'object' || Array.isArray(h.refs))
      throw Error('私信存储版本不受支持，请保留数据');
    for (const ref of Object.values(h.refs))
      if (
        !Array.isArray(ref?.parts) ||
        !ref.parts.length ||
        !ref.parts.every(isPart) ||
        !Number.isSafeInteger(ref.chars)
      )
        throw Error('私信提交索引无效');
    return h;
  }
  async function head() {
    const current = await get('head');
    if (current !== undefined) return validate(current);
    if ((await get('previous')) !== undefined)
      throw Error('私信当前清单缺失，已停止写入。可尝试导出上一份存档');
    return { version: 1, refs: {} };
  }
  async function value(ref) {
    const texts = await Promise.all(ref.parts.map(get));
    if (texts.some((part) => typeof part !== 'string')) throw Error('私信数据块缺失，保留数据并停止');
    const text = texts.join('');
    if (text.length !== ref.chars) throw Error('私信数据块不完整');
    return JSON.parse(text);
  }
  const parts = (h) => Object.values(h.refs).flatMap((ref) => ref.parts);
  async function write(items, replace = false, remove = []) {
    const previous = await head(),
      refs = replace ? {} : { ...previous.refs };
    for (const key of remove) delete refs[key];
    const staged = [];
    for (const { key, data } of items) {
      const text = JSON.stringify(data),
        id = uuid(),
        names = [];
      for (let i = 0; i < text.length; ) {
        const end = pmBlockEnd(text, i, 131072);
        const name = 'block:' + id + ':' + names.length;
        staged.push([name, text.slice(i, end)]);
        names.push(name);
        i = end;
      }
      refs[key] = { parts: names, chars: text.length };
    }
    const retained = {
      version: 1,
      refs: Object.fromEntries(
        Object.entries(previous.refs).filter(([key]) => !key.startsWith('transfer:'))
      ),
    };
    const next = { version: 1, refs },
      live = new Set(parts(next)),
      old = new Set(parts(retained));
    const obsolete = parts(previous).filter((key) => !live.has(key));
    // Track staged blocks before publication, including interrupted writes.
    const pending = (await get('staged')) || [];
    const candidates = [
      ...new Set([...pending.filter(isPart), ...obsolete, ...staged.map(([name]) => name)]),
    ];
    try {
      await set('staged', candidates);
      for (const [key, text] of staged) {
        await set(key, text);
        if ((await get(key)) !== text) throw Error('私信数据块回读失败');
      }
      await set('previous', retained);
      await set('head', next);
      if (pmCanonicalValue(await head()) !== pmCanonicalValue(next))
        throw Error('私信提交清单回读失败');
    } catch (error) {
      // A rejected write may still have published a new head.
      try {
        const current = await head(),
          fallback = await get('previous');
        const keep = new Set([
          ...parts(current),
          ...(fallback === undefined ? [] : parts(validate(fallback))),
        ]);
        if (pmCanonicalValue(current) === pmCanonicalValue(previous)) {
          for (const [key] of staged) if (!keep.has(key)) await gm.deleteValue(prefix + key);
          if (pending.length) await set('staged', pending);
          else await gm.deleteValue(prefix + 'staged');
        }
      } catch {}
      throw error;
    }
    // Never report a failed commit for maintenance after publication.
    try {
      const remaining = [];
      const retired = (await get('garbage')) || [];
      for (const key of new Set([...retired.filter(isPart), ...candidates])) {
        if (live.has(key)) continue;
        if (old.has(key)) {
          remaining.push(key);
          continue;
        }
        try {
          await gm.deleteValue(prefix + key);
        } catch {
          remaining.push(key);
        }
      }
      await set('garbage', remaining);
      await gm.deleteValue(prefix + 'staged');
    } catch {}
  }
  async function readMany(h, keys) {
    const result = [];
    for (let i = 0; i < keys.length; i += 16)
      result.push(
        ...(await Promise.all(
          keys.slice(i, i + 16).map((k) => (Object.hasOwn(h.refs, k) ? value(h.refs[k]) : undefined))
        ))
      );
    return result;
  }
  return {
    get: (key) =>
      serial(async () => {
        const h = await head();
        return h.refs[key] ? value(h.refs[key]) : undefined;
      }),
    getMany: (keys) => serial(async () => readMany(await head(), keys)),
    keys: (start) =>
      serial(async () => Object.keys((await head()).refs).filter((key) => key.startsWith(start))),
    all: (start) =>
      serial(async () => {
        const h = await head(),
          keys = Object.keys(h.refs).filter((key) => !start || key.startsWith(start)),
          values = await readMany(h, keys);
        return keys.map((key, i) => ({ key, data: values[i] }));
      }),
    previous: (keys) => serial(async () => readMany(validate(await get('previous')), keys)),
    atomic: (items) => serial(() => write(items)),
    replace: (items) => serial(() => write(items, true)),
    remove: (key) => serial(() => write([], false, [key])),
    removeMany: (keys) => serial(() => write([], false, keys)),
    checkpoint: (scope) => serial(() => get('checkpoint:' + scope)),
    saveCheckpoint: (scope, data) =>
      serial(async () => {
        const key = 'checkpoint:' + scope;
        await set(key, data);
        if (pmCanonicalValue(await get(key)) !== pmCanonicalValue(data)) throw Error('断点回读失败');
      }),
  };
}
