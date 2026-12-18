/**
 * popup 共享基础设施：消息超时、轮询/超时常量、页面状态（弹窗 / options 标签页）。
 */

export const SEND_TIMEOUT_MS = 8_000;
// 设备授权启动串联「请求设备码（后台单请求上限 20s）+ 打开授权页 + 首次 token 轮询（上限 20s）」，
// SW 冷启动或慢网络下 8s 会过早报失败，而后台仍会继续打开授权页，诱导用户重复点击。
export const OAUTH_SEND_TIMEOUT_MS = 60_000;
// 大目录/会话扫描（本地 .kimi-code 扫描、Web 会话 dry run 与批量归档）耗时随文件数与分页数增长。
// 后台授权与扫描均已单飞，进度经 auth.status / cli.usage.status 轮询获取；这里只放宽等待上限，
// 超时后不在 send 层自动重发，避免重复打开授权页或重复触发扫描/归档。
export const SCAN_SEND_TIMEOUT_MS = 60_000;
export const AUTH_POLL_INTERVAL_MS = 2_000;
export const CLI_PROGRESS_INTERVAL_MS = 500;
export const UI_MESSAGE_RESET_MS = 2_000;
export const BLOB_URL_REVOKE_MS = 1_000;

const MESSAGE_TIMEOUTS_MS = {
  'oauth.start': OAUTH_SEND_TIMEOUT_MS,
  'oauth.add': OAUTH_SEND_TIMEOUT_MS,
  'oauth.reauth': OAUTH_SEND_TIMEOUT_MS,
  'oauth.reset': OAUTH_SEND_TIMEOUT_MS,
  'cli.usage.refresh': SCAN_SEND_TIMEOUT_MS,
  'tidy.candidates': SCAN_SEND_TIMEOUT_MS,
  'tidy.apply': SCAN_SEND_TIMEOUT_MS
};

export function sendTimeoutMs(type) {
  return MESSAGE_TIMEOUTS_MS[type] ?? SEND_TIMEOUT_MS;
}

// options 标签页生命周期长，需要跟踪销毁做清理；弹窗关闭后脚本即终止。
export const pageState = {
  isOptionsTab: false,
  pageDestroyed: false
};

// popup.html 同时作为 options_ui（open_in_tab）打开；按实际场景加 class，
// 分别控制弹窗固定宽度和标签页自适应版式。
export function initMode() {
  chrome.tabs.getCurrent()
    .then((tab) => {
      pageState.isOptionsTab = Boolean(tab);
      document.body.classList.add(pageState.isOptionsTab ? 'is-options-tab' : 'is-popup');
    })
    .catch(() => {
      document.body.classList.add('is-popup');
    });
}

// 后台 service worker 可能休眠，消息加超时兜底，避免 UI 永久等待。
// 按消息类型取超时上限（可用 options.timeoutMs 覆盖）；成功、失败、同步抛错或超时
// 都在 finally 清理定时器，避免 options 长标签页残留悬挂 timer。超时仅拒绝当前调用，
// 不在此层重试：后台对授权与扫描已做单飞，重发会造成重复 UI 操作。
export function send(type, payload, options = {}) {
  const overrideMs = Number(options?.timeoutMs);
  const timeoutMs = Number.isFinite(overrideMs) && overrideMs > 0 ? overrideMs : sendTimeoutMs(type);
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('请求超时，请刷新页面或重启扩展后重试');
      error.code = 'SEND_TIMEOUT';
      error.timeoutMs = timeoutMs;
      reject(error);
    }, timeoutMs);
  });
  const request = (async () => chrome.runtime.sendMessage({ type, payload }))();
  return Promise.race([request, timeout]).finally(() => {
    clearTimeout(timer);
    timer = null;
  });
}
