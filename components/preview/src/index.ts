import {
  assertDocumentPreviewAllowed,
  confirmLargeFile,
  DocumentSizeError,
  getCachedBytes,
  installFetchInterceptor,
  loadBytes,
  normalizePath,
  refreshBytes,
  releaseMediaUrl,
} from "./file-loader";
import { digestHex, listSnapshots, loadSnapshotBytes, saveSnapshot } from "./history";
import { openWithApp } from "./open-in-app";
import { disposePaginatedHtml, getDocxZoomMode, renderDocx, repaginateDocx, setDocxZoom, type ZoomMode } from "./renderers/docx";
import { renderDoc } from "./renderers/doc";
import { renderDocxDiff, type DiffResult } from "./renderers/diff";
import { renderExcel } from "./renderers/excel";
import { renderMedia } from "./renderers/media";
import type { Renderer, RendererKind } from "./types";
import { PreviewDock, type DockHandlers } from "./ui/dock";
import cssText from "./styles.css";
import { formatTimestamp, getLocale, t, type Locale } from "./i18n";

const STYLE_ID = "kfp-styles";
const HOST_CLASS = "kfp-docx-body";
const WHEEL_ZOOM_COOLDOWN_MS = 120;

const RENDERERS: Record<RendererKind, Renderer> = {
  docx: renderDocx,
  doc: renderDoc,
  excel: renderExcel,
  media: renderMedia,
};

interface RenderedState {
  filePath: string;
  kind: RendererKind;
  bytesRef?: Uint8Array;
  currentHash?: string;
  host: HTMLElement;
  hiddenNodes: Array<{ el: HTMLElement; display: string }>;
  dock?: PreviewDock;
  dockObserver?: ResizeObserver;
  fileInput?: HTMLInputElement;
  diffResult?: DiffResult;
  renderSeq: number;
  currentScale?: number;
  failed: boolean;
  failedBytes?: Uint8Array;
  dockWired?: boolean;
  wheelTimer?: number;
  pendingWheelScale?: number;
}

const renderedPanels = new WeakMap<HTMLElement, RenderedState>();
let scheduled = false;
let currentLocale: Locale = getLocale();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function detectKind(filePath: string): RendererKind | null {
  if (/\.docx$/i.test(filePath)) return "docx";
  if (/\.doc$/i.test(filePath)) return "doc";
  if (/\.(xlsx|xls|xlsm|xlsb|ods)$/i.test(filePath)) return "excel";
  if (/\.(mp3|wav|m4a|aac|ogg|flac|mp4|mov|webm|m4v)$/i.test(filePath)) return "media";
  return null;
}

function injectStyles() {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = cssText;
  document.head.appendChild(style);
}

const CONTENT_EXCLUDE_SELECTOR = ".fp-body, .kfp-docx-body, .kfp-dock, [data-panel-content], .file-tree";
const HEADER_SELECTORS = [".panel-file-head", ".panel-file-header", ".fp-head", ".fp-header", ".panel-tab-title", ".ui-panel-header"];

function isInsideExcluded(el: Element): boolean {
  try {
    return !!el.closest(CONTENT_EXCLUDE_SELECTOR);
  } catch {
    return false;
  }
}

function findPathByTitle(root: ParentNode): string | null {
  const nodes = root.querySelectorAll<HTMLElement>("[title]");
  for (const el of Array.from(nodes)) {
    if (isInsideExcluded(el)) continue;
    const title = el.getAttribute("title");
    if (!title) continue;
    const trimmed = title.trim();
    if (!trimmed.includes("\n") && detectKind(trimmed)) return normalizePath(trimmed);
  }
  return null;
}

function findPathByText(root: ParentNode): string | null {
  const nodes = root.querySelectorAll<HTMLElement>("span, div");
  for (const el of Array.from(nodes)) {
    if (isInsideExcluded(el)) continue;
    if (el.children.length > 0) continue;
    const text = (el.textContent ?? "").trim();
    if (text.length > 5 && text.length <= 300 && detectKind(text) && !text.includes("\n")) {
      return normalizePath(text);
    }
  }
  return null;
}

function findSupportedPathInPanel(panel: HTMLElement): string | null {
  const headers = Array.from(panel.querySelectorAll<HTMLElement>(HEADER_SELECTORS.join(", ")));
  for (const header of headers) {
    const found = findPathByTitle(header);
    if (found) return found;
  }
  for (const header of headers) {
    const found = findPathByText(header);
    if (found) return found;
  }
  return findPathByTitle(panel) ?? findPathByText(panel);
}

function findBodyContainer(panel: HTMLElement): HTMLElement | null {
  for (const candidate of Array.from(panel.querySelectorAll<HTMLElement>(".fp-body"))) {
    if (!candidate.classList.contains(HOST_CLASS)) return candidate;
  }
  // 原生读取大文件失败时只显示 .fp-empty.fp-error，没有 .fp-body；这种错误态也由本组件接管。
  const content = panel.querySelector<HTMLElement>(".fp-content");
  if (!content) return null;
  for (const child of Array.from(content.children)) {
    if (child instanceof HTMLElement && child.matches(".fp-empty.fp-error")) return child;
  }
  return null;
}

function hideNativeStates(state: RenderedState) {
  const content = state.host.parentElement;
  if (!content) return;
  for (const child of Array.from(content.children)) {
    if (!(child instanceof HTMLElement) || child === state.host) continue;
    if (!child.matches(".fp-body, .fp-empty.fp-error")) continue;
    if (!state.hiddenNodes.some((item) => item.el === child)) {
      state.hiddenNodes.push({ el: child, display: child.style.display });
    }
    if (child.style.display !== "none") child.style.display = "none";
  }
}

function clearPanel(panel: HTMLElement) {
  const state = renderedPanels.get(panel);
  if (!state) return;
  for (const { el, display } of state.hiddenNodes) {
    el.style.display = display;
  }
  state.dockObserver?.disconnect();
  state.dock?.destroy();
  if (state.wheelTimer !== undefined) window.clearTimeout(state.wheelTimer);
  const content = state.host.querySelector<HTMLElement>(".kfp-content");
  if (content) disposePaginatedHtml(content);
  state.host.remove();
  if (state.kind === "media") releaseMediaUrl(state.filePath);
  renderedPanels.delete(panel);
}

function setLoading(container: HTMLElement, label: string) {
  container.replaceChildren();
  const status = document.createElement("div");
  status.className = "kfp-status";
  status.dataset.kind = "loading";
  const spinner = document.createElement("span");
  spinner.className = "kfp-spinner";
  const text = document.createElement("span");
  text.textContent = label;
  status.append(spinner, text);
  container.appendChild(status);
}

function showStatusError(container: HTMLElement, message: string, retry?: () => void) {
  container.replaceChildren();
  const status = document.createElement("div");
  status.className = "kfp-status";
  status.dataset.kind = "error";
  const text = document.createElement("span");
  text.textContent = message;
  status.appendChild(text);
  if (retry) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "kfp-retry";
    button.textContent = t("retry");
    button.addEventListener("click", retry);
    status.appendChild(button);
  }
  container.appendChild(status);
}

function showDocumentSizePrompt(
  state: RenderedState,
  error: DocumentSizeError,
  panel?: HTMLElement,
  container: HTMLElement = state.host,
  onConfirm?: () => void,
) {
  const size = `${(error.size / (1024 * 1024)).toFixed(1)} MB`;
  const status = document.createElement("div");
  status.className = "kfp-status";
  status.dataset.kind = "error";
  const text = document.createElement("span");
  text.textContent = error.archiveLimit
    ? t("archiveLimitBlocked")
    : t(error.requiresConfirmation ? "largeDocumentConfirm" : "largeDocumentBlocked", { size });
  status.appendChild(text);
  if (error.requiresConfirmation) {
    const preview = document.createElement("button");
    preview.type = "button";
    preview.className = "kfp-retry";
    preview.textContent = t("previewAnyway");
    preview.addEventListener("click", () => {
      if (onConfirm) {
        onConfirm();
      } else {
        confirmLargeFile(state.filePath);
        if (panel) retryPanel(panel, state.filePath, state.kind);
      }
    });
    status.appendChild(preview);
  }
  const open = document.createElement("button");
  open.type = "button";
  open.className = "kfp-retry";
  open.textContent = t("openInDefaultApp");
  open.addEventListener("click", () => {
    void openWithApp("system", state.filePath).then((result) => {
      if (!result.ok) showToast(state, result.error ? t("openFailedDetail", { msg: result.error }) : t("openFailed"));
    });
  });
  status.appendChild(open);
  container.replaceChildren(status);
}

function showToast(state: RenderedState, message: string) {
  if (!state.host.isConnected) return;
  const previous = state.host.querySelector<HTMLElement>(".kfp-toast");
  previous?.remove();
  const toast = document.createElement("div");
  toast.className = "kfp-toast";
  toast.setAttribute("role", "alert");
  toast.textContent = message;
  state.host.prepend(toast);
  window.setTimeout(() => {
    if (toast.isConnected) toast.remove();
  }, 4000);
}

function freshContent(state: RenderedState): HTMLElement {
  const old = state.host.querySelector<HTMLElement>(".kfp-content");
  const content = document.createElement("div");
  content.className = "kfp-content";
  if (old) {
    old.replaceWith(content);
    disposePaginatedHtml(old);
  } else {
    state.host.appendChild(content);
  }
  return content;
}

async function handleRefresh(state: RenderedState) {
  const seq = ++state.renderSeq;
  const scrollTop = state.host.scrollTop;
  let content: HTMLElement | null = null;
  try {
    if (state.kind === "docx" && state.bytesRef) {
      await saveSnapshot(state.filePath, state.bytesRef);
    }
    if (state.renderSeq !== seq || !state.host.isConnected) return;
    let bytes: Uint8Array;
    if (state.kind === "media") {
      releaseMediaUrl(state.filePath);
      bytes = new Uint8Array();
    } else {
      bytes = await refreshBytes(state.filePath);
    }
    if (state.renderSeq !== seq || !state.host.isConnected) return;
    state.bytesRef = bytes;
    state.failed = false;
    state.failedBytes = undefined;
    state.diffResult = undefined;
    if (state.kind === "docx") {
      state.currentHash = await digestHex(bytes);
      await saveSnapshot(state.filePath, bytes);
    }
    if (state.renderSeq !== seq || !state.host.isConnected) return;
    content = freshContent(state);
    await RENDERERS[state.kind]({ filePath: state.filePath, bytes, host: content });
    if (state.renderSeq !== seq || !content.isConnected) return;
    state.host.scrollTop = scrollTop;
    state.dock?.setState({ diffActive: false, currentHash: state.currentHash });
  } catch (error) {
    if (state.renderSeq !== seq || !state.host.isConnected) return;
    const message = t("actionFailed", { msg: errorMessage(error) });
    if (content && content.isConnected) {
      showStatusError(content, message, () => {
        void handleRefresh(state);
      });
    } else {
      showToast(state, message);
    }
  }
}

async function runDiff(state: RenderedState, baseBytes: Uint8Array, baseTime: number, baseLabel: string) {
  const seq = ++state.renderSeq;
  const content = freshContent(state);
  state.diffResult = undefined;
  setLoading(content, t("diffLoading"));
  try {
    const latest = await refreshBytes(state.filePath);
    if (state.renderSeq !== seq || !content.isConnected) return;
    state.bytesRef = latest;
    if (state.kind === "docx") state.currentHash = await digestHex(latest);
    const currentName = (state.filePath.split("/").pop() ?? t("docFallback")).replace(/\.docx$/i, "");
    const exportFileName = `${currentName}${t("redlineSuffix")}`;
    const result = await renderDocxDiff({
      baseBytes,
      currentBytes: latest,
      host: content,
      exportFileName,
    });
    if (state.renderSeq !== seq || !content.isConnected) return;
    state.diffResult = result;
    const identical = result.insCount === 0 && result.delCount === 0;
    state.dock?.setState({
      diffActive: true,
      currentHash: state.currentHash,
      diffLabel: identical ? t("diffIdentical", { label: baseLabel }) : t("diffCurrent", { label: baseLabel }),
      diffIns: result.insCount,
      diffDel: result.delCount,
    });
  } catch (error) {
    if (state.renderSeq !== seq || !content.isConnected) return;
    state.diffResult = undefined;
    if (error instanceof DocumentSizeError) {
      showDocumentSizePrompt(state, error, undefined, content, () => {
        confirmLargeFile(state.filePath);
        void runDiff(state, baseBytes, baseTime, baseLabel);
      });
    } else {
      showStatusError(content, t("diffFailed", { msg: errorMessage(error) }), () => {
        void runDiff(state, baseBytes, baseTime, baseLabel);
      });
    }
    state.dock?.setState({ diffActive: false });
  }
}

async function exitDiff(state: RenderedState) {
  const seq = ++state.renderSeq;
  const content = freshContent(state);
  state.diffResult = undefined;
  setLoading(content, t("loadingDoc"));
  try {
    if (!state.bytesRef) throw new Error(t("errEmptyFile"));
    await RENDERERS.docx({ filePath: state.filePath, bytes: state.bytesRef, host: content });
    if (state.renderSeq !== seq || !content.isConnected) return;
    state.dock?.setState({ diffActive: false });
  } catch (error) {
    if (state.renderSeq !== seq || !content.isConnected) return;
    showStatusError(content, t("previewFailed", { msg: errorMessage(error) }), () => {
      void exitDiff(state);
    });
    state.dock?.setState({ diffActive: false });
  }
}

function pickLocalFile(state: RenderedState) {
  if (!state.fileInput) {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".docx";
    input.hidden = true;
    input.addEventListener("change", async () => {
      const file = input.files?.[0];
      try {
        if (file) {
          assertDocumentPreviewAllowed(file.size, state.filePath, true);
          const bytes = new Uint8Array(await file.arrayBuffer());
          assertDocumentPreviewAllowed(bytes.byteLength, state.filePath, true);
          await runDiff(state, bytes, file.lastModified || Date.now(), file.name);
        }
      } catch (error) {
        showToast(state, t("actionFailed", { msg: errorMessage(error) }));
      } finally {
        input.value = "";
      }
    });
    state.fileInput = input;
    state.host.appendChild(input);
  }
  state.fileInput.click();
}

async function quickCompare(state: RenderedState) {
  try {
    const list = await listSnapshots(state.filePath);
    const currentHash = state.bytesRef ? await digestHex(state.bytesRef) : (state.currentHash ?? "");
    const latest = list.find((item) => item.hash !== currentHash);
    if (!latest) {
      await state.dock?.showHistoryPopover();
      return;
    }
    const bytes = await loadSnapshotBytes(latest.id);
    if (!bytes) {
      showToast(state, t("snapshotMissing"));
      return;
    }
    const label = formatTimestamp(latest.createdAt);
    await runDiff(state, bytes, latest.createdAt, label);
  } catch (error) {
    showToast(state, t("actionFailed", { msg: errorMessage(error) }));
  }
}

function positionDock(state: RenderedState, panel: HTMLElement) {
  if (!state.dock) return;
  if (state.host.dataset.state !== "ready" || !state.host.isConnected) {
    state.dock.element.style.display = "none";
    return;
  }
  state.dock.element.style.display = "";
  const panelRect = panel.getBoundingClientRect();
  const hostRect = state.host.getBoundingClientRect();
  const centerX = hostRect.left - panelRect.left + hostRect.width / 2;
  state.dock.element.style.left = `${centerX}px`;
  state.dock.element.style.maxWidth = `${Math.max(180, hostRect.width - 24)}px`;
  state.dock.fit();
}

function applyZoom(state: RenderedState, mode: ZoomMode | null) {
  if (state.kind !== "docx") return;
  setDocxZoom(state.host, mode);
  const content = state.host.querySelector<HTMLElement>(".kfp-content");
  if (content) repaginateDocx(content);
}

function cancelWheelZoom(state: RenderedState) {
  if (state.wheelTimer !== undefined) {
    window.clearTimeout(state.wheelTimer);
    state.wheelTimer = undefined;
  }
  state.pendingWheelScale = undefined;
}

function applyWheelZoom(state: RenderedState, deltaY: number) {
  if (state.kind !== "docx") return;
  const base = state.pendingWheelScale ?? state.currentScale ?? 1;
  const next = Math.min(3, Math.max(0.25, base * Math.exp(-deltaY * 0.005)));
  state.pendingWheelScale = next;
  if (state.wheelTimer !== undefined) return;
  applyZoom(state, { kind: "custom", scale: next });
  state.wheelTimer = window.setTimeout(() => {
    state.wheelTimer = undefined;
    const target = state.pendingWheelScale;
    state.pendingWheelScale = undefined;
    if (
      target !== undefined &&
      state.kind === "docx" &&
      state.host.isConnected &&
      Math.abs(target - (state.currentScale ?? 1)) > 0.001
    ) {
      applyZoom(state, { kind: "custom", scale: target });
    }
  }, WHEEL_ZOOM_COOLDOWN_MS);
}

function makeDockHandlers(state: RenderedState): DockHandlers {
  return {
    onRefresh: () => handleRefresh(state),
    onQuickCompare: () => quickCompare(state),
    onCompareWith: (bytes, baseTime, label) => runDiff(state, bytes, baseTime, label),
    onPickFile: () => pickLocalFile(state),
    onExport: () => {
      try {
        state.diffResult?.exportDocx();
      } catch (error) {
        showToast(state, t("actionFailed", { msg: errorMessage(error) }));
      }
    },
    onExitDiff: () => {
      void exitDiff(state);
    },
    onOpenExternal: () => {
      void openWithApp("system", state.filePath)
        .then((result) => {
          if (!result.ok) {
            showToast(state, result.error ? t("openFailedDetail", { msg: result.error }) : t("openFailed"));
          }
        })
        .catch((error) => showToast(state, t("openFailedDetail", { msg: errorMessage(error) })));
    },
    onZoomIn: () => {
      cancelWheelZoom(state);
      applyZoom(state, { kind: "custom", scale: Math.min(3, (state.currentScale ?? 1) * 1.2) });
    },
    onZoomOut: () => {
      cancelWheelZoom(state);
      applyZoom(state, { kind: "custom", scale: Math.max(0.25, (state.currentScale ?? 1) / 1.2) });
    },
    onZoomMode: (mode) => {
      cancelWheelZoom(state);
      applyZoom(state, { kind: mode });
    },
    onZoomCustom: (scale) => {
      cancelWheelZoom(state);
      applyZoom(state, { kind: "custom", scale });
    },
    onError: (message) => showToast(state, message),
  };
}

function setupDock(state: RenderedState, panel: HTMLElement) {
  if (!state.dockWired) {
    state.dockWired = true;
    state.host.addEventListener("kfp:resized", () => positionDock(state, panel));
    state.host.addEventListener("kfp:zoom", (e) => {
      const detail = (e as CustomEvent<{ scale: number; modeKind: "fit-width" | "fit-page" | "actual" | "custom" }>).detail;
      state.currentScale = detail.scale;
      state.dock?.setZoom(detail.scale, detail.modeKind);
    });
    state.host.addEventListener(
      "wheel",
      (e) => {
        if (!e.ctrlKey || state.kind !== "docx") return;
        e.preventDefault();
        applyWheelZoom(state, e.deltaY);
      },
      { passive: false },
    );
    const onAnchorActivate = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      const anchor = target?.closest("a");
      if (!anchor || !state.host.contains(anchor)) return;
      e.preventDefault();
      e.stopPropagation();
      const href = anchor.getAttribute("href") ?? "";
      if (href.startsWith("#")) {
        const rawId = href.slice(1);
        let targetId = rawId;
        try {
          targetId = decodeURIComponent(rawId);
        } catch {
          // keep raw fragment when not URI-encoded
        }
        if (targetId) {
          const findById = (root: ParentNode): HTMLElement | null => {
            for (const el of Array.from(root.querySelectorAll<HTMLElement>("[id]"))) {
              if (el.getAttribute("id") === targetId) return el;
            }
            return null;
          };
          const target = findById(state.host.querySelector(".kfp-content") ?? state.host) ?? findById(state.host);
          (target as (HTMLElement & { scrollIntoView?: (options?: ScrollIntoViewOptions) => void }) | null)?.scrollIntoView?.({ block: "center" });
        }
        return;
      }
      if (/^(https?:|mailto:)/i.test(href)) {
        window.open(href, "_blank", "noopener,noreferrer");
      }
    };
    state.host.addEventListener("click", onAnchorActivate);
    state.host.addEventListener("auxclick", onAnchorActivate);
  }
  if (!state.dockObserver) {
    state.dockObserver = new ResizeObserver(() => positionDock(state, panel));
    state.dockObserver.observe(state.host);
  }
  const initialScale = Number(state.host.querySelector<HTMLElement>(".kfp-content")?.dataset.scale);
  if (Number.isFinite(initialScale) && initialScale > 0) state.currentScale = initialScale;
  const dockState = {
    kind: state.kind,
    filePath: state.filePath,
    currentHash: state.currentHash,
    diffActive: false,
    zoomLabel: `${Math.round((state.currentScale ?? 1) * 100)}%`,
    zoomMode: getDocxZoomMode(state.host),
  };
  const handlers = makeDockHandlers(state);
  if (state.dock) {
    state.dock.update(dockState, handlers);
    positionDock(state, panel);
    return;
  }
  state.dock = new PreviewDock(panel, dockState, handlers);
}

function retryPanel(panel: HTMLElement, filePath: string, kind: RendererKind) {
  const state = renderedPanels.get(panel);
  if (state && state.filePath === filePath) {
    state.failed = false;
    state.failedBytes = undefined;
  }
  void mountPreview(panel, filePath, kind);
}

async function mountPreview(panel: HTMLElement, filePath: string, kind: RendererKind) {
  const existing = renderedPanels.get(panel);
  const cachedBytes = kind === "media" ? undefined : getCachedBytes(filePath);
  if (
    existing?.failed &&
    existing.filePath === filePath &&
    (existing.failedBytes === cachedBytes || cachedBytes === undefined)
  ) {
    return;
  }
  const hasNewContent =
    !!existing &&
    !existing.failed &&
    cachedBytes !== undefined &&
    existing.bytesRef !== undefined &&
    cachedBytes !== existing.bytesRef;
  if (
    existing?.filePath === filePath &&
    existing.host.isConnected &&
    existing.host.dataset.state !== "error" &&
    !hasNewContent
  ) {
    hideNativeStates(existing);
    return;
  }

  const bodyContainer = findBodyContainer(panel);
  if (!bodyContainer) return;

  const preservedScrollTop = existing && existing.filePath === filePath ? existing.host.scrollTop : 0;
  const preservedDock = existing?.dock;
  if (existing) {
    for (const { el, display } of existing.hiddenNodes) el.style.display = display;
    existing.dockObserver?.disconnect();
    if (existing.wheelTimer !== undefined) window.clearTimeout(existing.wheelTimer);
    const oldContent = existing.host.querySelector<HTMLElement>(".kfp-content");
    if (oldContent) disposePaginatedHtml(oldContent);
    if (existing.kind === "media") releaseMediaUrl(existing.filePath);
    existing.host.remove();
    renderedPanels.delete(panel);
  }

  const hiddenNodes: RenderedState["hiddenNodes"] = [{ el: bodyContainer, display: bodyContainer.style.display }];
  bodyContainer.style.display = "none";

  const host = document.createElement("div");
  host.className = `fp-body ${HOST_CLASS} kfp-kind-${kind}`;
  host.setAttribute("data-panel-content", "");
  for (const attr of Array.from(bodyContainer.attributes)) {
    if (attr.name.startsWith("data-v-")) host.setAttribute(attr.name, "");
  }
  host.dataset.state = "loading";
  setLoading(host, kind === "media" ? t("loadingMedia") : t("loadingDoc"));
  bodyContainer.insertAdjacentElement("afterend", host);

  const state: RenderedState = {
    filePath,
    kind,
    bytesRef: cachedBytes,
    host,
    hiddenNodes,
    dock: preservedDock,
    renderSeq: 0,
    failed: false,
  };
  renderedPanels.set(panel, state);
  if (preservedDock) {
    preservedDock.element.style.display = "none";
    preservedDock.update({ kind, filePath: state.filePath, currentHash: state.currentHash, diffActive: false }, makeDockHandlers(state));
  }

  try {
    const bytes = kind === "media" ? new Uint8Array() : cachedBytes ?? (await loadBytes(filePath));
    if (renderedPanels.get(panel) !== state) return;
    state.bytesRef = bytes;
    if (kind === "docx") {
      state.currentHash = await digestHex(bytes);
      await saveSnapshot(filePath, bytes);
    }
    if (renderedPanels.get(panel) !== state || !host.isConnected) return;

    const content = document.createElement("div");
    content.className = "kfp-content";
    host.replaceChildren(content);
    await RENDERERS[kind]({ filePath, bytes, host: content });
    if (renderedPanels.get(panel) !== state || !content.isConnected) return;
    if (preservedScrollTop > 0) host.scrollTop = preservedScrollTop;
    host.dataset.state = "ready";
    setupDock(state, panel);
    positionDock(state, panel);
  } catch (error) {
    if (renderedPanels.get(panel) !== state) return;
    const content = host.querySelector<HTMLElement>(".kfp-content");
    if (content) disposePaginatedHtml(content);
    state.failed = true;
    state.failedBytes = kind === "media" ? undefined : getCachedBytes(filePath);
    host.dataset.state = "error";
    if (error instanceof DocumentSizeError) showDocumentSizePrompt(state, error, panel);
    else {
      showStatusError(host, t("previewFailed", { msg: errorMessage(error) }), () => {
        retryPanel(panel, filePath, kind);
      });
    }
    for (const { el } of hiddenNodes) el.style.display = "";
  }
}

function scan() {
  scheduled = false;
  injectStyles();
  const locale = getLocale();
  const localeChanged = locale !== currentLocale;
  currentLocale = locale;
  const panels = document.querySelectorAll<HTMLElement>(".file-preview");
  for (const panel of panels) {
    const filePath = findSupportedPathInPanel(panel);
    const kind = filePath ? detectKind(filePath) : null;
    if (filePath && kind) {
      const state = renderedPanels.get(panel);
      if (localeChanged && state?.dock) state.dock.refreshLabels();
      void mountPreview(panel, filePath, kind);
    } else {
      clearPanel(panel);
    }
  }
}

function scheduleScan() {
  if (scheduled || document.hidden) return;
  scheduled = true;
  requestAnimationFrame(scan);
}

function isOwnNode(node: Node): boolean {
  const el = node instanceof Element ? node : node.parentElement;
  if (!el) return false;
  try {
    return !!el.closest(".kfp-docx-body, .kfp-dock");
  } catch {
    return false;
  }
}

function isOwnMutation(mutation: MutationRecord): boolean {
  if (isOwnNode(mutation.target)) return true;
  if (mutation.type !== "childList") return false;
  const nodes = Array.from(mutation.addedNodes).concat(Array.from(mutation.removedNodes));
  if (nodes.length === 0) return false;
  return nodes.every((node) => {
    if (!(node instanceof Element)) return false;
    try {
      return node.matches(".kfp-docx-body, .kfp-dock") || !!node.closest(".kfp-docx-body, .kfp-dock");
    } catch {
      return false;
    }
  });
}

const injectionFlag = window as unknown as { __kfpInjected?: boolean };
if (!injectionFlag.__kfpInjected) {
  injectionFlag.__kfpInjected = true;
  installFetchInterceptor();
  const observer = new MutationObserver((mutations) => {
    if (mutations.every(isOwnMutation)) return;
    scheduleScan();
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    characterData: true,
    attributeFilter: ["class", "style", "title", "lang"],
  });
  document.addEventListener("visibilitychange", scheduleScan);
  window.addEventListener("languagechange", scheduleScan);
  scheduleScan();
}
