export function pmRequestQueue(
  win,
  { account, fetcher = win.fetch?.bind(win), now = () => Date.now() } = {}
) {
  const scope = win.location.origin + '|' + account,
    key = 'flowPrivateMessageClockV1:' + scope,
    lock = 'flow-private-message-request-v1:' + scope;
  const aborted = () => new win.DOMException('已停止请求', 'AbortError');
  const storedClock = () => {
    let raw;
    try {
      raw = JSON.parse(win.localStorage.getItem(key) || '{}');
    } catch {
      throw Error('无法读取私信请求时钟');
    }
    return { last: 0, until: 0, intervalMs: 0, ...raw };
  };
  const saveClock = (value) => {
    win.localStorage.setItem(key, JSON.stringify(value));
  };
  const lease = (ms) => now() + Math.max(45000, ms + 30000);
  let owner = null;
  // Probe with no side effects. Isolated realms can reject even an empty lock callback.
  let direct;
  async function exclusive(signal, task) {
    const locks = win.navigator.locks;
    if (!locks?.request) throw Error('当前浏览器不支持私信任务锁');
    if (signal?.aborted) throw aborted();
    if (
      typeof win.Worker !== 'function' ||
      (await (direct ??= locks
        .request(lock, { ifAvailable: true }, () => true)
        .then(
          () => true,
          () => false
        )))
    ) {
      return locks.request(lock, signal ? { signal } : {}, () => task(signal));
    }
    if (signal?.aborted) throw aborted();
    // Keep the native promise in its own realm. A discarded sandbox must not strand a lock.
    const source = `let timer;
   onmessage=({data})=>{
    clearTimeout(timer);timer=setTimeout(()=>{postMessage(false);close();},90000);
    if(data)navigator.locks.request(data,()=>new Promise(()=>postMessage(true))).catch(()=>postMessage(false));
   };`;
    const url = win.URL.createObjectURL(new win.Blob([source], { type: 'text/javascript' }));
    const controller = new win.AbortController(),
      cancel = () => controller.abort();
    let worker, pulse;
    try {
      worker = new win.Worker(url);
      signal?.addEventListener('abort', cancel, { once: true });
      await new Promise((resolve, reject) => {
        const fail = () => {
          reject(Error('无法取得私信请求锁'));
          cancel();
        };
        controller.signal.addEventListener('abort', () => reject(aborted()), { once: true });
        worker.onerror = fail;
        worker.onmessage = (e) => (e.data === true ? resolve() : fail());
        worker.postMessage(lock);
        pulse = win.setInterval(() => worker.postMessage(null), 15000);
      });
      if (controller.signal.aborted) throw aborted();
      return await task(controller.signal);
    } finally {
      signal?.removeEventListener('abort', cancel);
      win.clearInterval(pulse);
      worker?.terminate();
      win.URL.revokeObjectURL(url);
    }
  }

  function readClock() {
    const clock = storedClock();
    if (!clock.owner || clock.expires <= now() || !Number.isFinite(clock.expires)) clock.intervalMs = 0;
    return clock;
  }
  async function setInterval(seconds) {
    const intervalMs = Math.max(0, seconds * 1000);
    if (!Number.isFinite(seconds) || !Number.isFinite(intervalMs)) throw Error('请输入有效数字');
    await exclusive(null, () => {
      owner = crypto.randomUUID();
      const clock = storedClock(),
        time = now();
      if (clock.last > time + 60000) clock.last = time;
      saveClock({ ...clock, owner, intervalMs, expires: lease(intervalMs) });
    });
  }
  async function release() {
    const token = owner;
    if (!token) return;
    await exclusive(null, () => {
      const clock = storedClock();
      if (clock.owner === token) saveClock({ ...clock, owner: null, intervalMs: 0, expires: 0 });
      if (token === owner) owner = null;
    });
  }
  function wait(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(aborted());
        return;
      }
      const cancel = () => {
          win.clearTimeout(timer);
          reject(aborted());
        },
        timer = win.setTimeout(() => {
          signal?.removeEventListener('abort', cancel);
          resolve();
        }, Math.max(0, ms));
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }
  async function read(url, { signal, intervalMs = 0, raw = false, beforeRead } = {}) {
    return exclusive(signal, async (signal) => {
      for (;;) {
        if (signal?.aborted) throw aborted();
        const clock = storedClock(),
          time = now();
        if (clock.until > time)
          throw Object.assign(Error('限流冷却尚未结束'), { status: 429, retryAt: clock.until });
        if (clock.last > time + 60000)
          throw Object.assign(Error('系统时间变化，请暂停后重试'), { clock: true });
        if (owner && clock.owner === owner) {
          if (clock.expires - time < 15000) saveClock({ ...clock, expires: lease(clock.intervalMs) });
        } else if (
          clock.intervalMs > 0 &&
          (!clock.owner || !Number.isFinite(clock.expires) || clock.expires <= time)
        ) {
          // A sleeping tab or a legacy scan can still own the scan lock.
          const held = (await win.navigator.locks.query?.())?.held;
          if (!held?.some((x) => x.name === 'flow-private-message-scan-v1:' + scope))
            clock.intervalMs = 0;
        }
        const delay = clock.last + Math.max(0, intervalMs, clock.intervalMs) - time;
        if (!(delay > 0)) break;
        await wait(Math.min(delay, 1000), signal);
      }
      if (beforeRead && !beforeRead()) return null;
      const clock = storedClock();
      if (owner && owner === clock.owner) clock.expires = lease(clock.intervalMs);
      saveClock({ ...clock, last: now() });
      const controller = new win.AbortController(),
        cancel = () => controller.abort(),
        timer = win.setTimeout(cancel, 20000);
      signal?.addEventListener('abort', cancel, { once: true });
      try {
        let response;
        try {
          response = await fetcher(url, {
            method: 'GET',
            credentials: 'same-origin',
            mode: 'same-origin',
            redirect: 'error',
            signal: controller.signal,
          });
        } catch (error) {
          if (error?.name === 'TypeError')
            throw Object.assign(Error('私信网络请求失败'), { network: true });
          throw error;
        }
        if (signal?.aborted) throw aborted();
        if (!response.ok) {
          const error = Error('请求失败（' + response.status + '）');
          error.status = response.status;
          if (response.status === 429) {
            const value = response.headers.get('Retry-After'),
              seconds = value && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : NaN;
            const parsed = Number.isFinite(seconds) ? now() + seconds * 1000 : Date.parse(value || '');
            error.retryAt = Math.max(now() + 60000, Number.isFinite(parsed) ? parsed : 0);
            saveClock({ ...storedClock(), until: error.retryAt });
          }
          if (response.headers.get('cf-mitigated') === 'challenge') error.challenge = true;
          throw error;
        }
        const text = await response.text();
        if (new TextEncoder().encode(text).byteLength > 4 * 1024 * 1024)
          throw Error('单次私信响应超过 4 MiB');
        if (raw) return text;
        if (!/application\/json/i.test(response.headers.get('content-type') || ''))
          throw Object.assign(Error('返回了验证或登录页面'), { challenge: true });
        let body;
        try {
          body = JSON.parse(text);
        } catch {
          throw Error('私信响应不是有效 JSON');
        }
        return body;
      } catch (error) {
        if (signal?.aborted) throw aborted();
        if (error.name === 'AbortError') throw Object.assign(Error('私信请求超时'), { network: true });
        throw error;
      } finally {
        win.clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      }
    });
  }
  return { read, wait, clock: readClock, setInterval, release };
}
