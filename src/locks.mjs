import { userscriptLock } from './shared/lock.mjs';

export function recoveryLocks(win, onLost = () => {}) {
  let direct,
    lost = false;
  const owners = new Set();
  function check() {
    if (lost || [...owners].some((owns) => !owns())) throw Error('私信任务锁已失效，请刷新页面后继续');
  }
  async function request(name, options, task) {
    if (typeof options === 'function') {
      task = options;
      options = {};
    }
    check();
    const native = win.navigator.locks;
    if (!native?.request) throw Error('当前浏览器不支持私信任务锁');
    // Probe without running a business callback. A rejected write must never be replayed.
    if (
      typeof win.Worker !== 'function' ||
      (await (direct ??= Promise.resolve()
        .then(() => native.request(name, { ifAvailable: true }, () => true))
        .then(
          () => true,
          () => false
        )))
    ) {
      return native.request(name, options, task);
    }
    const result = await userscriptLock(
      win,
      name,
      async (owns) => {
        owners.add(owns);
        try {
          check();
          return { value: await task({ name }) };
        } finally {
          owners.delete(owns);
        }
      },
      () => {
        lost = true;
        onLost();
      },
      undefined,
      { ifAvailable: options.ifAvailable, heartbeatMs: 15000, leaseMs: 90000 }
    );
    if (result === null && options.ifAvailable) return task(null);
    return result.value;
  }
  return { request, check };
}
