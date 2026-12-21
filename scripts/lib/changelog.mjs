// 注册表内嵌 changelog 只保留最新的有限个版本条目，完整历史保存在各组件的 CHANGELOG.md。
const VERSION_HEADING_RE = /^## v?(\d+(?:\.\d+)*)(?:\s|[（(])/gm;

export function recentChangelog(text, limit = 10) {
  const source = String(text ?? '');
  const headings = [...source.matchAll(VERSION_HEADING_RE)];
  if (headings.length <= limit) return source.trim();
  return source.slice(0, headings[limit].index).trim();
}
