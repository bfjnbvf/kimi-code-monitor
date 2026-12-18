// 组件 Release 资产地址：下载走不可变版本化 GitHub Release 资产，commit ref 仅作溯源。
import path from 'node:path';

export const RELEASE_TAG_RE = /^(?!.*\.\.)(?!\.)(?!.*\.$)[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const RELEASE_ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.zip$/;

export function normalizeReleaseTag(tag, manifestVersion) {
  const value = String(tag || `v${manifestVersion}`).trim();
  if (!RELEASE_TAG_RE.test(value) || /[%\\/?#]/.test(value)) {
    throw new Error(`非法 Release tag：${value}`);
  }
  return value;
}

export function validateReleaseAsset(asset) {
  if (typeof asset !== 'string' || !RELEASE_ASSET_RE.test(asset) || /[%\\/?#]/.test(asset) || asset.includes('..')) {
    throw new Error(`非法 Release 资产名：${asset}`);
  }
  return asset;
}

export function releaseAssetUrl(repo, tag, asset) {
  const parsed = new URL(repo);
  if (parsed.protocol !== 'https:' || parsed.host !== 'github.com' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`注册表 repo 必须是有效的 GitHub 仓库地址：${repo}`);
  }
  const repoPath = parsed.pathname.replace(/^\//, '').replace(/\/$/, '');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repoPath)) throw new Error(`注册表 repo 路径无效：${repo}`);
  const safeTag = normalizeReleaseTag(tag);
  const safeAsset = validateReleaseAsset(asset);
  return `https://github.com/${repoPath}/releases/download/${safeTag}/${safeAsset}`;
}

export function componentReleaseFields(repo, tag, payload) {
  if (typeof payload !== 'string' || !payload.endsWith('.zip') || payload.includes('\\') || payload.startsWith('/')) {
    throw new Error(`非法组件 payload：${payload}`);
  }
  const safeTag = normalizeReleaseTag(tag);
  const asset = validateReleaseAsset(path.posix.basename(payload));
  return { tag: safeTag, asset, url: releaseAssetUrl(repo, safeTag, asset) };
}

export function assertImmutableComponentEntry(repo, id, entry) {
  if (!/^[a-f0-9]{40}$/.test(entry?.ref || '')) throw new Error(`${id} 缺少完整 commit ref`);
  const expected = componentReleaseFields(repo, entry?.tag, entry?.payload);
  if (entry?.asset !== expected.asset) throw new Error(`${id} asset 与 payload 不一致`);
  if (typeof entry?.url === 'string' && entry.url !== expected.url) throw new Error(`${id} url 与 tag/asset 不一致`);
  return expected;
}
