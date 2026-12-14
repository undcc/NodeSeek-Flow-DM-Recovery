// Keep the native lock's promise inside its own worker compartment.
export function userscriptLock(
  win,
  name,
  task,
  onLost = () => {},
  signal,
  { heartbeatMs = 2000, leaseMs = 8000, probe = () => {}, ifAvailable = false } = {}
) {
  // A manager can discard its sandbox without terminating the page's worker.
  const source = `let release,timer,sequence=0,leaseMs,controller,expires=0;
 const now=()=>performance.timeOrigin+performance.now();
 const arm=()=>{expires=now()+leaseMs;clearTimeout(timer);timer=setTimeout(()=>{postMessage({type:'lost'});controller.abort();release?.();close();},leaseMs);postMessage({type:'lease',expires});};
 onmessage=e=>{
  if(e.data.type==='acquire'){
   leaseMs=e.data.leaseMs;controller=new AbortController();arm();
   setInterval(()=>postMessage({type:'ping',sequence:++sequence}),e.data.heartbeatMs);
   const options=e.data.ifAvailable?{ifAvailable:true}:{signal:controller.signal};
   navigator.locks.request(e.data.name,options,lock=>{
    if(e.data.ifAvailable&&!lock){postMessage({type:'busy'});return;}
    return new Promise(resolve=>{release=resolve;postMessage({type:'acquired',expires});});
   }).then(()=>postMessage({type:'released'}),error=>postMessage({type:'error',message:error.message}));
  }else if(e.data.type==='pong'&&e.data.sequence===sequence)arm();
  else if(e.data.type==='release')release?.();
 };`;
  return new Promise((resolve, reject) => {
    const url = win.URL.createObjectURL(new win.Blob([source], { type: 'text/javascript' }));
    let worker;
    const cancel = () => {
      if (!running) {
        finished = true;
        end();
      }
    };
    const end = (error, value) => {
      signal?.removeEventListener('abort', cancel);
      worker?.terminate();
      win.URL.revokeObjectURL(url);
      error ? reject(error) : resolve(value);
    };
    try {
      worker = new win.Worker(url);
    } catch (error) {
      end(error);
      return;
    }
    let running = false,
      finished = false,
      expires = 0;
    const owns = () => !finished && win.performance.timeOrigin + win.performance.now() < expires;
    if (signal?.aborted) {
      end();
      return;
    }
    signal?.addEventListener('abort', cancel, { once: true });
    worker.onerror = () => {
      if (finished) return;
      finished = true;
      onLost();
      end(Error('后台锁失效，未继续写入数据'));
    };
    worker.onmessage = (event) => {
      if (finished) return;
      if (event.data?.type === 'ping') {
        // Native listeners may survive after the manager's messaging bridge is invalidated.
        void Promise.resolve()
          .then(probe)
          .then(
            () => {
              if (!finished) worker.postMessage({ type: 'pong', sequence: event.data.sequence });
            },
            () => {}
          );
        return;
      }
      if (event.data?.type === 'lease') {
        expires = event.data.expires;
        return;
      }
      if (ifAvailable && event.data?.type === 'busy' && !running) {
        finished = true;
        end(null, null);
        return;
      }
      if (event.data?.type === 'lost') {
        finished = true;
        onLost();
        end(Error('后台页面已失去响应，正在重新连接'));
        return;
      }
      if (event.data?.type === 'error') {
        finished = true;
        onLost();
        end(Error('无法获取后台锁：' + event.data.message));
        return;
      }
      if (event.data?.type !== 'acquired' || running) return;
      running = true;
      expires = event.data.expires;
      void Promise.resolve()
        .then(() => {
          if (!owns()) throw Error('后台锁已过期，未继续写入数据');
          return task(owns);
        })
        .then(
          (value) => {
            if (finished) return;
            finished = true;
            end(null, value);
          },
          (error) => {
            if (finished) return;
            finished = true;
            end(error);
          }
        );
    };
    worker.postMessage({ type: 'acquire', name, heartbeatMs, leaseMs, ifAvailable });
  });
}
