import { loadEngine } from "../engine";
import type { Renderer } from "../types";

export type ZoomModeKind = "fit-width" | "fit-page" | "actual" | "custom";

export type ZoomMode =
  | { kind: "fit-width" }
  | { kind: "fit-page" }
  | { kind: "actual" }
  | { kind: "custom"; scale: number };

const observers = new WeakMap<HTMLElement, { observer: ResizeObserver; timer: number }>();
const repaginators = new WeakMap<HTMLElement, () => void>();
const zoomModes = new WeakMap<HTMLElement, ZoomMode>();

const DROP_TAGS = new Set([
  "script",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "base",
  "meta",
  "link",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "option",
  "video",
  "audio",
  "source",
  "track",
]);
const SAFE_LINK_RE = /^(https?:|mailto:|#|data:image\/)/i;
const SAFE_SRC_RE = /^(data:|blob:)/i;

function sanitizeCss(css: string): string {
  return css
    .replace(/@import[^;]*;?/gi, "")
    .replace(/url\(\s*(['"]?)([^)'"]*)\1\s*\)/gi, (match, _quote: string, rawTarget: string) => {
      const target = String(rawTarget).trim().toLowerCase();
      return target.startsWith("data:") || target.startsWith("#") ? match : "none";
    })
    .replace(/expression\s*\(/gi, "(");
}

export function sanitizeDocxHtml(html: string): string {
  const template = document.createElement("template");
  template.innerHTML = html;
  const content = template.content;
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_ELEMENT);
  const toRemove: Element[] = [];
  let current = walker.nextNode();
  while (current) {
    const el = current as Element;
    const tag = el.tagName.toLowerCase();
    if (DROP_TAGS.has(tag)) {
      toRemove.push(el);
      current = walker.nextNode();
      continue;
    }
    if (tag === "style") {
      el.textContent = sanitizeCss(el.textContent ?? "");
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim();
      if (name.startsWith("on") || name === "srcdoc" || name === "action" || name === "formaction" || name === "poster") {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === "href" || name === "xlink:href") {
        if (!SAFE_LINK_RE.test(value)) el.removeAttribute(attr.name);
        continue;
      }
      if (name === "src" || name === "srcset") {
        if (!SAFE_SRC_RE.test(value)) el.removeAttribute(attr.name);
        continue;
      }
      if (name === "style") {
        el.setAttribute(attr.name, sanitizeCss(value));
      }
    }
    current = walker.nextNode();
  }
  for (const el of toRemove) el.remove();
  return template.innerHTML;
}

function pageGeometryOf(html: string): { widthPx: number; heightPx: number } {
  const widthMatch = /data-page-width=["']?([\d.]+)/.exec(html);
  const heightMatch = /data-page-height=["']?([\d.]+)/.exec(html);
  const parsedWidth = widthMatch ? Number(widthMatch[1]) : Number.NaN;
  const parsedHeight = heightMatch ? Number(heightMatch[1]) : Number.NaN;
  const widthPt = Number.isFinite(parsedWidth) && parsedWidth > 0 ? parsedWidth : 595.3;
  const heightPt = Number.isFinite(parsedHeight) && parsedHeight > 0 ? parsedHeight : 841.9;
  return { widthPx: (widthPt * 96) / 72, heightPx: (heightPt * 96) / 72 };
}

export function setDocxZoom(scrollEl: HTMLElement, mode: ZoomMode | null) {
  if (mode === null || mode.kind === "fit-width") zoomModes.delete(scrollEl);
  else if (mode.kind === "custom") {
    zoomModes.set(scrollEl, { kind: "custom", scale: Math.min(3, Math.max(0.25, mode.scale)) });
  } else {
    zoomModes.set(scrollEl, mode);
  }
}

export function getDocxZoomMode(scrollEl: HTMLElement): ZoomModeKind {
  return zoomModes.get(scrollEl)?.kind ?? "fit-width";
}

export function repaginateDocx(contentEl: HTMLElement) {
  repaginators.get(contentEl)?.();
}

export function disposePaginatedHtml(host: HTMLElement) {
  const previous = observers.get(host);
  if (previous) {
    previous.observer.disconnect();
    window.clearTimeout(previous.timer);
    observers.delete(host);
  }
  repaginators.delete(host);
}

export async function renderPaginatedHtml(rawHtml: string, host: HTMLElement) {
  const engine = await loadEngine();
  const html = sanitizeDocxHtml(rawHtml);
  const { widthPx: pageWidthPx, heightPx: pageHeightPx } = pageGeometryOf(html);

  disposePaginatedHtml(host);

  let lastWidth = 0;
  let lastHeight = 0;
  const entry = { observer: null as unknown as ResizeObserver, timer: 0 };
  const repaginate = () => {
    const scrollEl = host.parentElement;
    const scrollStyle = scrollEl ? getComputedStyle(scrollEl) : null;
    const paddingY = scrollStyle
      ? (Number.parseFloat(scrollStyle.paddingTop) || 0) + (Number.parseFloat(scrollStyle.paddingBottom) || 0)
      : 0;
    const availableWidth = Math.max(200, host.clientWidth - 32);
    const availableHeight = Math.max(200, (scrollEl?.clientHeight ?? 600) - paddingY);
    const fitWidthScale = Math.min(1, availableWidth / pageWidthPx);
    const fitHeightScale = Math.min(1, availableHeight / pageHeightPx);
    const mode = zoomModes.get(scrollEl ?? host) ?? { kind: "fit-width" as const };

    let scale = fitWidthScale;
    if (mode.kind === "fit-page") scale = fitHeightScale;
    else if (mode.kind === "actual") scale = 1;
    else if (mode.kind === "custom") scale = mode.scale;

    host.dataset.scale = String(scale);
    engine.paginateHtml(html, host, {
      scale,
      pageGap: 16,
      showPageNumbers: true,
    });
    host.dispatchEvent(
      new CustomEvent("kfp:zoom", {
        bubbles: true,
        detail: { scale, modeKind: mode.kind },
      }),
    );
  };
  repaginators.set(host, repaginate);

  repaginate();
  lastWidth = host.clientWidth;
  lastHeight = host.parentElement?.clientHeight ?? 0;

  const observer = new ResizeObserver(() => {
    if (!host.isConnected) return;
    host.dispatchEvent(new CustomEvent("kfp:resized", { bubbles: true }));
    const width = host.clientWidth;
    const height = host.parentElement?.clientHeight ?? 0;
    if (Math.abs(width - lastWidth) < 2 && Math.abs(height - lastHeight) < 2) return;
    lastWidth = width;
    lastHeight = height;
    window.clearTimeout(entry.timer);
    entry.timer = window.setTimeout(() => {
      if (!host.isConnected) return;
      repaginate();
    }, 100);
  });
  entry.observer = observer;
  observer.observe(host);
  const scrollContainer = host.parentElement;
  if (scrollContainer) observer.observe(scrollContainer);
  observers.set(host, entry);
}

export const renderDocx: Renderer = async ({ bytes, host }) => {
  const engine = await loadEngine();
  const html = await engine.convertDocxToHtml(bytes, {
    paginationMode: engine.PaginationMode.Paginated,
    renderHeadersAndFooters: true,
    renderFootnotesAndEndnotes: true,
    renderTrackedChanges: false,
    showInsertionsAndDeletions: false,
  });
  await renderPaginatedHtml(html, host);
};
