/**
 * 本地 HTTP 服务（kimi web / kap）直读会话文件：把官方文件接口包装成虚拟目录句柄，
 * 直接复用 src/cli-usage.js 的 scanSessionsDirectory 增量扫描与汇总逻辑。
 * 仅允许本机回环 http origin；接口失败时抛出由上层回退目录句柄扫描。
 */

import { isSessionDirName } from './session-files.js';

const META_TIMEOUT_MS = 4_000;
const LIST_TIMEOUT_MS = 10_000;
const HEAD_TIMEOUT_MS = 5_000;
const FILE_TIMEOUT_MS = 30_000;
const MAX_NON_206_INCREMENTAL_BYTES = 32 * 1024 * 1024;

let missingMtimeCounter = 0;

function httpStatusError(status, message = `HTTP ${status}`) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function isExplicitNotFound(error) {
  return error?.status === 404 || error?.code === 404 || error?.code === 'ENOENT';
}

export function normalizeLoopbackOrigin(rawOrigin) {
  let url;
  try {
    url = new URL(String(rawOrigin || ''));
  } catch {
    throw new Error('本地服务地址格式无效');
  }
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.pathname && url.pathname !== '/')
  ) {
    throw new Error('本地服务地址必须是无路径的回环 http 地址');
  }
  return url.origin;
}

export function joinFsPath(dir, name) {
  const base = String(dir || '').replace(/[/\\]+$/, '');
  const child = String(name || '').replace(/^[/\\]+/, '');
  return `${base}/${child}`;
}

function authHeaders(token) {
  return token ? { Authorization: `Bearer ${token}`, Accept: 'application/json' } : { Accept: 'application/json' };
}

async function fetchJson(fetchImpl, url, token, timeoutMs, init = {}) {
  const response = await fetchImpl(url, {
    ...init,
    headers: { ...authHeaders(token), ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) throw httpStatusError(response.status, `本地服务 HTTP ${response.status}`);
  return response.json();
}

async function resolveDataDir(base, token, fetchImpl) {
  // 桌面本地服务的 meta 直接给 home_dir；kimi web（CLI）服务的 meta 不带 home_dir，
  // 回退用 fs:home 的用户主目录拼 .kimi-code，再用 fs:browse(sessions) 校验目录确实存在。
  try {
    const body = await fetchJson(fetchImpl, `${base}/api/v1/meta`, token, META_TIMEOUT_MS);
    const data = body?.data && typeof body.data === 'object' ? body.data : body;
    if (typeof data?.home_dir === 'string' && data.home_dir.trim()) return data.home_dir.trim();
  } catch {
    // meta 不可用时继续尝试 fs:home
  }

  const homeBody = await fetchJson(fetchImpl, `${base}/api/v1/fs:home`, token, META_TIMEOUT_MS);
  const homeData = homeBody?.data && typeof homeBody.data === 'object' ? homeBody.data : homeBody;
  const userHome = homeData?.home;
  if (typeof userHome !== 'string' || !userHome.trim()) throw new Error('本地服务未返回用户主目录');
  const candidate = joinFsPath(userHome.trim(), '.kimi-code');
  await listSubdirectories(base, token, joinFsPath(candidate, 'sessions'), fetchImpl);
  return candidate;
}

async function listSubdirectories(base, token, dirPath, fetchImpl) {
  const url = `${base}/api/v1/fs:browse?path=${encodeURIComponent(dirPath)}`;
  const body = await fetchJson(fetchImpl, url, token, LIST_TIMEOUT_MS);
  if (body && body.code !== undefined && body.code !== 0) {
    const error = new Error(body.msg || `fs:browse code ${body.code}`);
    error.code = body.code;
    if (body.code === 404) error.status = 404;
    throw error;
  }
  const data = body?.data && typeof body.data === 'object' ? body.data : body;
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  return entries
    .filter((entry) => entry && entry.is_dir === true && typeof entry.name === 'string')
    .map((entry) => ({
      name: entry.name,
      path: typeof entry.path === 'string' && /^(?:\/|[A-Za-z]:)/.test(entry.path) ? entry.path : joinFsPath(dirPath, entry.name)
    }));
}

async function headWireMetadata(absPath, base, token, fetchImpl) {
  const url = `${base}/api/v1/fs:content?path=${encodeURIComponent(absPath)}`;
  const response = await fetchImpl(url, {
    method: 'HEAD',
    headers: authHeaders(token),
    signal: AbortSignal.timeout(HEAD_TIMEOUT_MS)
  });
  if (!response.ok) throw httpStatusError(response.status);
  const rawSize = response.headers.get('content-length');
  const size = Number(rawSize);
  if (rawSize == null || rawSize === '' || !Number.isFinite(size) || size < 0) throw new Error('缺少文件大小');
  const parsedLm = Date.parse(response.headers.get('last-modified') || '');
  // 缺 last-modified 时用每次 HEAD 都变化的负序号，避免 lastModified 恒 0 导致同尺寸重写被 unchanged 短路
  const lastModified = Number.isFinite(parsedLm) ? parsedLm : -(++missingMtimeCounter);
  return { size, lastModified };
}

async function readRangeBytes(absPath, start, end, base, token, fetchImpl) {
  const expected = Math.max(0, end - start);
  if (expected === 0) return new ArrayBuffer(0);
  const url = `${base}/api/v1/fs:content?path=${encodeURIComponent(absPath)}`;
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { ...authHeaders(token), Range: `bytes=${start}-${end - 1}` },
    signal: AbortSignal.timeout(FILE_TIMEOUT_MS)
  });
  if (!response.ok) throw httpStatusError(response.status);
  if (response.status === 206) {
    const buffer = await response.arrayBuffer();
    if (buffer.byteLength !== expected) throw new Error('Range 响应长度不一致');
    return buffer;
  }
  // 服务端忽略 Range 返回 200 全量：超大文件的增量区间直接抛错让上层回退目录句柄，
  // 其余用流式读取丢弃 < start 的字节并在读满 end 后取消，避免整文件缓冲与反复下载。
  const contentLength = Number(response.headers.get('content-length'));
  if (start > 0 && Number.isFinite(contentLength) && contentLength > MAX_NON_206_INCREMENTAL_BYTES) {
    throw new Error('本地服务未按 Range 返回且文件过大，请回退目录句柄扫描');
  }
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let readOffset = 0;
    try {
      while (readOffset < end) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        const chunkStart = readOffset;
        const chunkEnd = chunkStart + chunk.byteLength;
        readOffset = chunkEnd;
        if (chunkEnd <= start || chunk.byteLength === 0) continue;
        const from = Math.max(0, start - chunkStart);
        const to = Math.min(chunk.byteLength, end - chunkStart);
        if (to > from) chunks.push(chunk.subarray(from, to));
      }
    } finally {
      try { await reader.cancel(); } catch {}
      reader.releaseLock?.();
    }
    const collected = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    if (collected < expected) throw new Error('Range 响应不完整');
    const out = new Uint8Array(expected);
    let writeOffset = 0;
    for (const chunk of chunks) {
      out.set(chunk, writeOffset);
      writeOffset += chunk.byteLength;
    }
    return out.buffer;
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength >= end) return buffer.slice(start, end);
  throw new Error('Range 响应不完整');
}

export async function createServerSessionsHandle({ origin, token = '', fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('当前环境不支持 fetch');
  const base = normalizeLoopbackOrigin(origin);
  const homeDir = await resolveDataDir(base, token, fetchImpl);
  const sessionsRootPath = joinFsPath(homeDir, 'sessions');

  const agentsHandleFor = (sessionPath) => ({
    name: 'agents',
    kind: 'directory',
    async *entries() {
      let agentDirs = [];
      try {
        agentDirs = await listSubdirectories(base, token, joinFsPath(sessionPath, 'agents'), fetchImpl);
      } catch (error) {
        // 仅明确不存在的 agents 目录视为无 wire 文件；401/403/5xx 等错误向上抛触发回退
        if (isExplicitNotFound(error)) return;
        throw error;
      }
      for (const agent of agentDirs) {
        const wireAbsPath = joinFsPath(agent.path, 'wire.jsonl');
        yield [agent.name, {
          name: agent.name,
          kind: 'directory',
          async getFileHandle(fileName) {
            if (fileName !== 'wire.jsonl') throw httpStatusError(404, 'not found');
            // 预做一次 HEAD：404（尚未生成 wire）抛带 status=404 的错误供上层跳过，
            // 其余非 ok 状态同样抛出；成功后的 size/mtime 供 getFile() 直接复用。
            const meta = await headWireMetadata(wireAbsPath, base, token, fetchImpl);
            return {
              name: 'wire.jsonl',
              kind: 'file',
              async getFile() {
                return {
                  size: meta.size,
                  lastModified: meta.lastModified,
                  slice: (start, end) => ({
                    arrayBuffer: () => readRangeBytes(wireAbsPath, start, end, base, token, fetchImpl)
                  })
                };
              }
            };
          }
        }];
      }
    }
  });

  const sessionHandleFor = (sessionDir) => ({
    name: sessionDir.name,
    kind: 'directory',
    async getDirectoryHandle(name) {
      if (name !== 'agents') throw httpStatusError(404, 'not found');
      return agentsHandleFor(sessionDir.path);
    }
  });

  const workspaceHandleFor = (ws) => ({
    name: ws.name,
    kind: 'directory',
    async *entries() {
      const sessionDirs = await listSubdirectories(base, token, ws.path, fetchImpl);
      for (const s of sessionDirs) {
        if (isSessionDirName(s.name)) yield [s.name, sessionHandleFor(s)];
      }
    }
  });

  const sessionsDirHandle = {
    name: 'sessions',
    kind: 'directory',
    async *entries() {
      const workspaces = await listSubdirectories(base, token, sessionsRootPath, fetchImpl);
      for (const ws of workspaces) {
        yield [ws.name, workspaceHandleFor(ws)];
      }
    }
  };

  const configTomlPath = joinFsPath(homeDir, 'config.toml');
  const rootHandle = {
    name: '.kimi-code',
    kind: 'directory',
    homeDir,
    async getDirectoryHandle(name) {
      if (name === 'sessions') return sessionsDirHandle;
      throw httpStatusError(404, 'not found');
    },
    async getFileHandle(name) {
      if (name !== 'config.toml') throw httpStatusError(404, 'not found');
      return {
        name: 'config.toml',
        async getFile() {
          const url = `${base}/api/v1/fs:content?path=${encodeURIComponent(configTomlPath)}`;
          const response = await fetchImpl(url, {
            headers: authHeaders(token),
            signal: AbortSignal.timeout(FILE_TIMEOUT_MS)
          });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return new File([await response.arrayBuffer()], 'config.toml');
        }
      };
    }
  };

  return { rootHandle, homeDir, sourceKey: `server:${base}:${homeDir}` };
}
