/**
 * 消息来源守卫：后台特权 handler 的纵深防御。
 *
 * 能到达 onMessage 的发送者有三类：
 * - 扩展自有页面：popup（sender 无 tab）与选项页/其他扩展标签页（sender 带
 *   tab），sender.id 等于自身扩展 ID，且 URL 为 chrome-extension://<自身 id>/ 前缀——全量放行；
 * - 内容脚本：sender.id 等于自身扩展 ID，sender.url 是宿主页面 URL（http/https），
 *   仅「回环 + 已动态授权 origin」的来源，且消息类型属于内容脚本实际使用的白名单；
 * - 网页/其他扩展：未配置 externally_connectable，到不了这里；sender.id 缺失或不符一律拒绝。
 *
 * 注意不能用「有没有 tab」区分扩展页面与内容脚本——选项页以标签页打开时
 * sender 同样带 tab，必须按 URL 前缀判定；无 tab 的发送者也必须带自身扩展
 * 页面 URL 前缀，不再做无 tab 兜底放行。内容侧新增 sendMessage 调用点时
 * 同步维护白名单。
 */

import { isAuthorizedContentUrl } from './dynamic-hosts.js';
import { DEFAULT_WEB_PORT } from '../host-patterns.js';

// 内容脚本会发送的全部消息类型（与 src/content.js、src/content/ 的
// chrome.runtime.sendMessage 调用点一一对应）。
// webtoken.report 已随失效的月额度候选通路移除，不再注册后台 handler。
const CONTENT_MESSAGE_TYPES = new Set([
  'quota.fetch',
  'oauth.start',
  'cli.usage.status',
  'cli.usage.server.source',
  'cli.usage.refresh',
  'cli.usage.open_settings',
  'external.status',
  'pet.asset.active',
  'bookmarks.mutate'
]);

export async function authorizeMessage(type, sender) {
  const extensionId = chrome.runtime?.id;
  // 所有合法发送者（扩展页面与本扩展内容脚本）的 sender.id 都是自身扩展 ID
  if (typeof extensionId !== 'string' || !extensionId || sender?.id !== extensionId) return false;

  const url = typeof sender.url === 'string' ? sender.url : '';
  // 扩展自有页面（popup / 选项页标签）：按自身扩展 ID 的 URL 前缀识别
  const ownPrefix = `chrome-extension://${extensionId}/`;
  if (url.startsWith(ownPrefix)) return true;
  // 无 tab 又不是自身扩展页面 URL：不属于任何合法发送者形态
  if (!sender.tab) return false;
  // 内容脚本：来源必须是静态或动态授权站点，且消息类型在白名单内
  if (!CONTENT_MESSAGE_TYPES.has(type)) return false;
  // 收藏写入比一般查询更敏感，只允许默认 Kimi 本地页面，动态授权站点也不能写。
  if (type === 'bookmarks.mutate') {
    try {
      const source = new URL(url);
      if (source.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(source.hostname) ||
          source.port !== String(DEFAULT_WEB_PORT)) return false;
    } catch {
      return false;
    }
  }
  return isAuthorizedContentUrl(url);
}
