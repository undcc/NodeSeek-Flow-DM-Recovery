import { messageArchiveGM } from './shared/message-archive-gm.mjs';
import { messageArchiveStore } from './shared/message-archive-store.mjs';
import { recoveryEngine } from './engine.mjs';
import { recoveryUI } from './ui.mjs';
import { recoveryLocks } from './locks.mjs';

export async function startPrivateMessageRecovery(win, gm, page) {
  if (win !== win.top || !/^\/notification\/?$/.test(win.location.pathname)) return null;
  const getAccount = () => {
    const value = page.__config__?.user?.member_id;
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null;
  };
  const locks = recoveryLocks(win);
  const guarded = Object.fromEntries(
    ['getValue', 'setValue', 'deleteValue'].map((key) => [
      key,
      (...args) => {
        locks.check();
        return gm[key](...args);
      },
    ])
  );
  const store = messageArchiveStore(messageArchiveGM(guarded, { prefix: 'nodeseek-dm-recovery-v1:' }), {
    producer: 'recovery',
    locks,
  });
  let bound,
    engine,
    ui,
    timer,
    hidden = false,
    ready = false;
  function detach() {
    engine?.dispose();
    ui?.dispose();
    ready = false;
  }
  async function bind() {
    if (hidden) return;
    const account = getAccount();
    if (engine && bound === account && ready) return;
    detach();
    bound = account;
    const next = recoveryEngine(win, {
      store,
      getAccount,
      onChange: (state) => {
        if (engine === next) ui.render(state);
      },
    });
    engine = next;
    ui = recoveryUI(win, { engine, store, getAccount });
    try {
      await next.init();
      if (engine === next) ready = true;
    } catch (error) {
      if (engine !== next) return;
      ready = true;
      ui.render({ task: null, running: false, storageError: account ? error.message : null });
      if (!account) {
        const status = win.document.querySelector('.nsfr-error');
        if (status) status.textContent = error.message;
      }
    }
  }
  async function refresh() {
    if (hidden) return;
    if (bound !== getAccount()) {
      await bind();
      return;
    }
    if (ready && bound) {
      const current = engine;
      try {
        await current.refresh();
      } catch (error) {
        if (current === engine && bound === getAccount() && !hidden)
          ui.render({ task: null, running: false, storageError: error.message });
      }
    }
  }
  function poll() {
    if (hidden) return;
    if (bound !== getAccount() || engine?.state().elsewhere) void refresh();
    timer = win.setTimeout(poll, !bound ? 250 : 2000);
  }
  win.addEventListener('focus', refresh);
  win.document.addEventListener('visibilitychange', () => {
    if (!win.document.hidden) void refresh();
  });
  win.addEventListener('pagehide', () => {
    hidden = true;
    win.clearTimeout(timer);
    detach();
  });
  win.addEventListener('pageshow', () => {
    if (hidden) {
      hidden = false;
      void bind();
      poll();
    }
  });
  await bind();
  poll();
  return {
    get engine() {
      return engine;
    },
    get ui() {
      return ui;
    },
    store,
  };
}
