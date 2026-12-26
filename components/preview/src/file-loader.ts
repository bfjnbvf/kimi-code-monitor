import { DocumentSizeError } from "./document-size-error";
import { t } from "./i18n";
import type { CachedFile } from "./types";

export { DocumentSizeError };

const fileCache = new Map<string, CachedFile>();
const cacheWriteTickets = new Map<string, number>();
let nextCacheWriteTicket = 0;
let cacheGeneration = 0;
let cachedBytesTotal = 0;
const MAX_CACHE_BYTES = 96 * 1024 * 1024;
export const AUTO_PREVIEW_BYTES = 10 * 1024 * 1024;
export const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;

const confirmedLargeFiles = new Set<string>();

export function confirmLargeFile(rawPath: string): void {
  confirmedLargeFiles.add(resolveFilePath(rawPath));
}

export function assertDocumentPreviewAllowed(size: number, filePath: string, userConfirmed = false): void {
  if (size > MAX_DOCUMENT_BYTES) throw new DocumentSizeError(size, false);
  if (size > AUTO_PREVIEW_BYTES && !userConfirmed && !confirmedLargeFiles.has(filePath)) {
    throw new DocumentSizeError(size, true);
  }
}
const pathIndexByName = new Map<string, string[]>();
const mediaUrls = new Map<string, string>();

const originalFetch = window.fetch.bind(window);

interface EndpointContext {
  origin: string;
  headers: Record<string, string>;
}

let apiContext: EndpointContext | null = null;
let currentSessionId: string | null = null;

const SUPPORTED_PATH_RE = /\.(docx|doc|xlsx|xls|xlsm|xlsb|ods|mp3|wav|m4a|aac|ogg|flac|mp4|mov|webm|m4v)$/i;

function isLoopbackOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    return url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  } catch {
    return false;
  }
}

function isTrustedOrigin(origin: string): boolean {
  if (!origin || origin === "null") return false;
  return origin === window.location.origin || isLoopbackOrigin(origin);
}

function indexWorkspacePaths(paths: string[]) {
  for (const p of paths) {
    if (!p || typeof p !== "string") continue;
    const normalized = normalizePath(p);
    if (!SUPPORTED_PATH_RE.test(normalized)) continue;
    const name = normalized.split("/").pop()!;
    const list = pathIndexByName.get(name) ?? [];
    if (!list.includes(normalized)) list.push(normalized);
    pathIndexByName.set(name, list);
  }
}

function touchEntry(key: string): CachedFile | undefined {
  const entry = fileCache.get(key);
  if (!entry) return undefined;
  fileCache.delete(key);
  fileCache.set(key, entry);
  return entry;
}

function clearFileCache() {
  cacheGeneration += 1;
  cacheWriteTickets.clear();
  fileCache.clear();
  cachedBytesTotal = 0;
  for (const url of mediaUrls.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
  mediaUrls.clear();
  pathIndexByName.clear();
  confirmedLargeFiles.clear();
}

function putCache(key: string, bytes: Uint8Array, generation: number, ticket: number) {
  if (generation !== cacheGeneration) return;
  if (!bytes.byteLength || bytes.byteLength > MAX_DOCUMENT_BYTES || bytes.byteLength > MAX_CACHE_BYTES) return;
  if (bytes.byteLength > AUTO_PREVIEW_BYTES && !confirmedLargeFiles.has(key)) return;
  const lastTicket = cacheWriteTickets.get(key);
  if (lastTicket !== undefined && ticket < lastTicket) return;
  cacheWriteTickets.set(key, ticket);
  const prev = fileCache.get(key);
  if (prev) {
    cachedBytesTotal -= prev.bytes.byteLength;
    fileCache.delete(key);
  }
  fileCache.set(key, { bytes });
  cachedBytesTotal += bytes.byteLength;
  while (cachedBytesTotal > MAX_CACHE_BYTES && fileCache.size > 1) {
    const oldestKey = fileCache.keys().next().value as string | undefined;
    if (oldestKey === undefined || oldestKey === key) break;
    const oldest = fileCache.get(oldestKey);
    fileCache.delete(oldestKey);
    if (oldest) cachedBytesTotal -= oldest.bytes.byteLength;
  }
}

export function getCachedBytes(filePath: string): Uint8Array | undefined {
  const resolved = resolveFilePath(filePath);
  const entry = touchEntry(resolved);
  if (entry && entry.bytes.byteLength > AUTO_PREVIEW_BYTES && !confirmedLargeFiles.has(resolved)) return undefined;
  return entry?.bytes;
}

export function resolveFilePath(filePath: string): string {
  const normalized = normalizePath(filePath);
  if (fileCache.has(normalized) || mediaUrls.has(normalized)) return normalized;
  if (/^(?:\/|[A-Za-z]:)/.test(normalized)) return normalized;
  const name = normalized.split("/").pop() ?? normalized;
  const candidates = pathIndexByName.get(name);
  if (candidates && candidates.length > 0) {
    if (candidates.includes(normalized)) return normalized;
    const parts = normalized.split(/…|\.\.\./);
    if (parts.length > 1) {
      const tail = parts.pop()?.replace(/^\/+/, "");
      if (tail) {
        const match = candidates.find((c) => c.endsWith(tail));
        if (match) return match;
      }
    }
    if (candidates.length === 1) return candidates[0];
  }
  return normalized;
}

export function normalizePath(path: string): string {
  let p = path.trim();
  if (/^Users\//.test(p)) p = `/${p}`;
  try {
    p = decodeURIComponent(p);
  } catch {
    // keep raw path
  }
  return p.replace(/\\/g, "/");
}

function estimateBase64Bytes(content: string): number {
  const trimmed = content.replace(/\s+/g, "");
  const padding = trimmed.endsWith("==") ? 2 : trimmed.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function getSessionId(): string | null {
  const m = window.location.pathname.match(/\/sessions\/([^/]+)/);
  return m ? m[1] : null;
}

function collectHeaders(init: RequestInit | undefined, input: RequestInfo | URL): Record<string, string> {
  const headers: Record<string, string> = {};
  const rawHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  if (!rawHeaders) return headers;
  try {
    new Headers(rawHeaders).forEach((value, key) => {
      const lower = key.toLowerCase();
      if (lower === "range" || lower.startsWith("if-") || lower === "cache-control" || lower === "content-type" || lower === "content-length") return;
      headers[key] = value;
    });
  } catch {
    // ignore malformed headers
  }
  return headers;
}

interface InterceptInfo {
  isFsList: boolean;
  contentType: string;
  bodyPath: string;
}

async function processInterceptedResponse(clone: Response, info: InterceptInfo): Promise<void> {
  const { isFsList, contentType, bodyPath } = info;
  if (!isFsList || !contentType.includes("application/json")) return;
  const json = (await clone.json()) as {
    items?: Array<{ path?: string; name?: string }>;
    results?: Array<{ path?: string; name?: string }>;
    data?: { items?: Array<{ path?: string; name?: string }>; results?: Array<{ path?: string; name?: string }> };
  };
  const items = json.items ?? json.results ?? json.data?.items ?? json.data?.results ?? [];
  if (!Array.isArray(items)) return;
  indexWorkspacePaths(
    items.map((it) => (it && typeof it === "object" ? it.path ?? (it.name ? `${bodyPath.replace(/\/$/, "")}/${it.name}` : "") : "")),
  );
}

export function installFetchInterceptor() {
  const flag = window as unknown as { __kfpFetchWrapped?: boolean };
  if (flag.__kfpFetchWrapped) return;
  flag.__kfpFetchWrapped = true;

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const isFsRead = url.includes("/fs:read") || url.includes("/fs:content") || url.includes(":download");
    const isFsList = url.includes("/fs:list") || url.includes("/fs:suggest");
    if (!isFsRead && !isFsList) return originalFetch(input, init);

    let parsed: URL | null = null;
    try {
      parsed = new URL(url, window.location.href);
    } catch {
      parsed = null;
    }
    if (!parsed || !isTrustedOrigin(parsed.origin)) return originalFetch(input, init);

    const sessionId = getSessionId();
    if (sessionId && currentSessionId && sessionId !== currentSessionId) clearFileCache();
    if (sessionId) currentSessionId = sessionId;

    const headers = collectHeaders(init, input);
    if (!apiContext || apiContext.origin !== parsed.origin) {
      apiContext = { origin: parsed.origin, headers };
    } else if (Object.keys(headers).length > 0) {
      apiContext.headers = { ...apiContext.headers, ...headers };
    }

    let bodyPath = "";
    if (typeof init?.body === "string") {
      try {
        const parsedBody = JSON.parse(init.body) as { path?: string };
        if (typeof parsedBody.path === "string") bodyPath = parsedBody.path;
      } catch {
        // ignore non-JSON body
      }
    }
    const response = await originalFetch(input, init);
    if (!response.ok || !isFsList) return response;

    let clone: Response;
    try {
      clone = response.clone();
    } catch {
      return response;
    }
    const contentType = response.headers.get("content-type") ?? "";
    void processInterceptedResponse(clone, { isFsList, contentType, bodyPath }).catch(() => {
      // 缓存失败不影响客户端原生请求
    });
    return response;
  };
}

export interface OpenFileResult {
  ok: boolean;
  error?: string;
}

async function readErrorDetail(res: Response): Promise<string> {
  try {
    const text = (await res.text()).trim();
    if (text) {
      try {
        const data = JSON.parse(text) as { error?: unknown; message?: unknown };
        const nested = data.error && typeof data.error === "object" ? (data.error as { message?: unknown }).message : data.error;
        const message = nested ?? data.message;
        if (typeof message === "string" && message) return message;
      } catch {
        // not JSON
      }
      return text.slice(0, 200);
    }
  } catch {
    // ignore body read failures
  }
  return "HTTP " + res.status;
}

async function openWithDesktop(appId: string, filePath: string): Promise<OpenFileResult> {
  const desktop = (window as unknown as {
    kimiDesktop?: { openInApp?: (id: string, path: string) => Promise<{ ok?: boolean; error?: string }> };
  }).kimiDesktop;
  if (typeof desktop?.openInApp !== "function") return { ok: false, error: "桌面打开接口不可用" };
  try {
    const result = await desktop.openInApp(appId, filePath);
    return { ok: result?.ok === true, error: result?.error };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function openInDefaultApp(filePath: string): Promise<OpenFileResult> {
  const endpoint = apiContext;
  const sessionId = getSessionId();
  let serverError = "";
  if (endpoint && sessionId) {
    try {
      const url = endpoint.origin + "/api/v1/sessions/" + encodeURIComponent(sessionId) + "/fs:open";
      const res = await originalFetch(url, {
        method: "POST",
        headers: { ...endpoint.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ path: filePath }),
      });
      if (res.ok) return { ok: true };
      serverError = await readErrorDetail(res);
    } catch (error) {
      serverError = error instanceof Error ? error.message : String(error);
    }
  }
  const desktopResult = await openWithDesktop("system", filePath);
  if (desktopResult.ok) return desktopResult;
  return { ok: false, error: desktopResult.error || serverError || undefined };
}

export async function openFileInApp(appId: string, rawPath: string): Promise<OpenFileResult> {
  const filePath = resolveFilePath(rawPath);
  if (appId === "system") return openInDefaultApp(filePath);
  const desktopResult = await openWithDesktop(appId, filePath);
  if (desktopResult.ok) return desktopResult;
  const endpoint = apiContext;
  const sessionId = getSessionId();
  if (!endpoint || !sessionId) return desktopResult;
  try {
    const url = endpoint.origin + "/api/v1/sessions/" + encodeURIComponent(sessionId) + "/fs:open-in";
    const res = await originalFetch(url, {
      method: "POST",
      headers: { ...endpoint.headers, "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: appId, path: filePath }),
    });
    if (res.ok) return { ok: true };
    return { ok: false, error: await readErrorDetail(res) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function readDocumentResponse(res: Response, filePath: string): Promise<Uint8Array> {
  const declaredSize = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declaredSize)) assertDocumentPreviewAllowed(declaredSize, filePath);
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    assertDocumentPreviewAllowed(bytes.byteLength, filePath);
    return bytes;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > MAX_DOCUMENT_BYTES || (total > AUTO_PREVIEW_BYTES && !confirmedLargeFiles.has(filePath))) {
        await reader.cancel().catch(() => {});
        assertDocumentPreviewAllowed(total, filePath);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function globalContentUrl(endpoint: EndpointContext, filePath: string): string {
  const url = new URL("/api/v1/fs:content", endpoint.origin);
  url.searchParams.set("path", filePath);
  return url.href;
}

function isAbsoluteFilePath(filePath: string): boolean {
  return /^(?:\/|[A-Za-z]:)/.test(filePath);
}

async function readGlobalBytes(endpoint: EndpointContext, filePath: string, refreshing = false): Promise<Uint8Array> {
  const res = await originalFetch(globalContentUrl(endpoint, filePath), {
    method: "GET",
    headers: endpoint.headers,
    cache: "no-store",
  });
  if (!res.ok) throw new Error(t(refreshing ? "errRefreshFailed" : "errReadFailed", { status: res.status }));
  const bytes = await readDocumentResponse(res, filePath);
  if (!bytes.byteLength) throw new Error(t(refreshing ? "errRefreshEmpty" : "errEmptyFile"));
  return bytes;
}

async function downloadFullBytes(endpoint: EndpointContext, sessionId: string, filePath: string, relativeHint?: string): Promise<Uint8Array> {
  const candidates: string[] = [];
  if (relativeHint) candidates.push(relativeHint);
  const workspaceMarker = "/workspace/";
  const markerIdx = filePath.indexOf(workspaceMarker);
  if (markerIdx >= 0) candidates.push(filePath.slice(markerIdx + workspaceMarker.length));
  candidates.push(filePath.replace(/^\/+/, ""));
  let res: Response | null = null;
  for (const candidate of [...new Set(candidates)]) {
    const encodedPath = candidate.split("/").filter(Boolean).map(encodeURIComponent).join("/");
    res = await originalFetch(`${endpoint.origin}/api/v1/sessions/${encodeURIComponent(sessionId)}/fs/${encodedPath}:download`, {
      method: "GET",
      headers: endpoint.headers,
      cache: "no-store",
    });
    if (res.ok) break;
  }
  if (!res?.ok) throw new Error(t("errReadFailed", { status: res?.status ?? "network error" }));
  const bytes = await readDocumentResponse(res, filePath);
  if (!bytes.byteLength) throw new Error(t("errEmptyFile"));
  return bytes;
}

export async function loadBytes(rawPath: string): Promise<Uint8Array> {
  const filePath = resolveFilePath(rawPath);
  const cached = touchEntry(filePath);
  if (cached) {
    assertDocumentPreviewAllowed(cached.bytes.byteLength, filePath);
    return cached.bytes;
  }

  const generation = cacheGeneration;
  const ticket = ++nextCacheWriteTicket;
  const endpoint = apiContext;
  const sessionId = getSessionId();
  if (!endpoint) throw new Error(t("errNoConnection"));
  if (!sessionId) {
    const bytes = await readGlobalBytes(endpoint, filePath);
    putCache(filePath, bytes, generation, ticket);
    return bytes;
  }

  const res = await originalFetch(`${endpoint.origin}/api/v1/sessions/${encodeURIComponent(sessionId)}/fs:read`, {
    method: "POST",
    headers: { ...endpoint.headers, "Content-Type": "application/json" },
    body: JSON.stringify({ path: filePath }),
  });
  if (!res.ok && isAbsoluteFilePath(filePath)) {
    const bytes = await readGlobalBytes(endpoint, filePath);
    putCache(filePath, bytes, generation, ticket);
    return bytes;
  }
  if (!res.ok) throw new Error(t("errReadFailed", { status: res.status }));
  const raw = (await res.json()) as {
    path?: string;
    content?: string;
    encoding?: string;
    truncated?: boolean;
    data?: { path?: string; content?: string; encoding?: string; truncated?: boolean };
    result?: { path?: string; content?: string; encoding?: string; truncated?: boolean };
  };
  const data = raw.data ?? raw.result ?? raw;
  if (data.truncated) {
    // fs:read 对较大文件会截断并标记 truncated；按 10 MB 自动预览与 50 MB 硬上限
    // 改用 :download，未声明长度时由流式读取在阈值处中止。
    const bytes = await downloadFullBytes(endpoint, sessionId, filePath, typeof data.path === "string" ? data.path : undefined);
    putCache(filePath, bytes, generation, ticket);
    return bytes;
  }
  if (typeof data.content !== "string") throw new Error(t("errEmptyFile"));
  if (data.encoding === "base64") {
    assertDocumentPreviewAllowed(estimateBase64Bytes(data.content), filePath);
  }
  const bytes = data.encoding === "base64" ? base64ToBytes(data.content) : new TextEncoder().encode(data.content);
  assertDocumentPreviewAllowed(bytes.byteLength, filePath);
  putCache(filePath, bytes, generation, ticket);
  return bytes;
}

export async function refreshBytes(rawPath: string): Promise<Uint8Array> {
  const filePath = resolveFilePath(rawPath);
  const generation = cacheGeneration;
  const ticket = ++nextCacheWriteTicket;
  const endpoint = apiContext;
  const sessionId = getSessionId();
  if (!endpoint) throw new Error(t("errNoConnectionShort"));
  if (!sessionId) {
    const bytes = await readGlobalBytes(endpoint, filePath, true);
    putCache(filePath, bytes, generation, ticket);
    return bytes;
  }

  const res = await originalFetch(`${endpoint.origin}/api/v1/sessions/${encodeURIComponent(sessionId)}/fs:read`, {
    method: "POST",
    headers: { ...endpoint.headers, "Content-Type": "application/json", "Cache-Control": "no-cache" },
    body: JSON.stringify({ path: filePath }),
    cache: "no-store",
  });
  if (!res.ok && isAbsoluteFilePath(filePath)) {
    const bytes = await readGlobalBytes(endpoint, filePath, true);
    putCache(filePath, bytes, generation, ticket);
    return bytes;
  }
  if (!res.ok) throw new Error(t("errRefreshFailed", { status: res.status }));
  const raw = (await res.json()) as {
    path?: string;
    content?: string;
    encoding?: string;
    truncated?: boolean;
    data?: { path?: string; content?: string; encoding?: string; truncated?: boolean };
    result?: { path?: string; content?: string; encoding?: string; truncated?: boolean };
  };
  const data = raw.data ?? raw.result ?? raw;
  if (data.truncated) {
    const bytes = await downloadFullBytes(endpoint, sessionId, filePath, typeof data.path === "string" ? data.path : undefined);
    putCache(filePath, bytes, generation, ticket);
    return bytes;
  }
  if (typeof data.content !== "string") throw new Error(t("errRefreshEmpty"));
  if (data.encoding === "base64") {
    assertDocumentPreviewAllowed(estimateBase64Bytes(data.content), filePath);
  }
  const bytes = data.encoding === "base64" ? base64ToBytes(data.content) : new TextEncoder().encode(data.content);
  assertDocumentPreviewAllowed(bytes.byteLength, filePath);
  putCache(filePath, bytes, generation, ticket);
  return bytes;
}

export async function loadMediaUrl(rawPath: string): Promise<string> {
  const filePath = resolveFilePath(rawPath);
  const cachedUrl = mediaUrls.get(filePath);
  if (cachedUrl) return cachedUrl;

  const endpoint = apiContext;
  const sessionId = getSessionId();
  if (!endpoint) throw new Error(t("errNoConnection"));
  if (!sessionId) {
    const url = globalContentUrl(endpoint, filePath);
    mediaUrls.set(filePath, url);
    return url;
  }

  let relativePath = filePath.replace(/^\/+/, "");
  const workspaceMarker = "/workspace/";
  const markerIdx = filePath.indexOf(workspaceMarker);
  if (markerIdx >= 0) relativePath = filePath.slice(markerIdx + workspaceMarker.length);
  const encodedPath = relativePath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  const url = `${endpoint.origin}/api/v1/sessions/${encodeURIComponent(sessionId)}/fs/${encodedPath}:download`;
  mediaUrls.set(filePath, url);
  return url;
}

export function releaseMediaUrl(rawPath: string) {
  const filePath = resolveFilePath(rawPath);
  const url = mediaUrls.get(filePath);
  if (!url) return;
  mediaUrls.delete(filePath);
  try {
    URL.revokeObjectURL(url);
  } catch {
    // ignore
  }
}
