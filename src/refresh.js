// 只调度可见界面的工作。协议超时、重连与后台数据接收使用独立时钟。
export const REFRESH = Object.freeze({ clock: 1000, settle: 2000, fallback: 10000, slow: 60000 });

export function visibleInterval(task, period, { resume = false } = {}) {
  const page = globalThis.document;
  let timer = null;
  let last = Date.now();
  let running = false;
  function tick() {
    if (page?.hidden || running) return;
    last = Date.now();
    running = true;
    try {
      const result = task();
      if (result?.then) {
        Promise.resolve(result).catch(console.warn).finally(() => { running = false; });
      } else running = false;
    } catch (error) {
      running = false;
      console.warn(error);
    }
  }
  function stop() {
    if (timer != null) clearInterval(timer);
    timer = null;
  }
  function sync() {
    stop();
    if (page?.hidden) return;
    timer = setInterval(tick, period);
    timer?.unref?.();
    if (resume || Date.now() - last >= period) tick();
  }
  sync();
  page?.addEventListener?.('visibilitychange', sync);
  return () => {
    stop();
    page?.removeEventListener?.('visibilitychange', sync);
  };
}
