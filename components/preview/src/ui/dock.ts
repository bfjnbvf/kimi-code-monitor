import { clearSnapshots, listSnapshots, loadSnapshotBytes, type SnapshotMeta } from "../history";
import { listAppsForFile, openWithApp, type OpenInAppItem } from "../open-in-app";
import { formatTimestamp, t } from "../i18n";

export type PresetZoomMode = "fit-width" | "fit-page" | "actual";

export interface DockHandlers {
  onRefresh: () => Promise<void>;
  onCompareWith: (baseBytes: Uint8Array, baseTime: number, label: string) => Promise<void>;
  onQuickCompare: () => Promise<void>;
  onPickFile: () => void;
  onExport: () => void;
  onExitDiff: () => void;
  onOpenExternal: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomMode: (mode: PresetZoomMode) => void;
  onZoomCustom: (scale: number) => void;
  onError: (message: string) => void;
}

export interface DockState {
  kind: string;
  filePath: string;
  currentHash?: string;
  diffActive: boolean;
  diffLabel?: string;
  diffIns?: number;
  diffDel?: number;
  zoomLabel?: string;
  zoomMode?: PresetZoomMode | "custom";
}

const SCOPE_ATTR = "data-v-689b8660";

const ICON_PATHS = {
  refresh: "M20 11A8.1 8.1 0 0 0 4.5 9M4 5v4h4m-4 4a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4",
  diff: "M16 3h5v5M4 20L21 3M21 16v5h-5M15 15l6 6M4 4l5 5",
  chevron: "m6 15 6-6 6 6",
  open: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3",
  download: "M12 3v12m0 0 4-4m-4 4-4-4M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2",
  close: "M18 6 6 18M6 6l12 12",
  plus: "M12 5v14M5 12h14",
  minus: "M5 12h14",
  check: "m5 12 5 5L20 7",
} as const;

type IconName = keyof typeof ICON_PATHS;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class PreviewDock {
  readonly element: HTMLElement;
  private popover: HTMLElement | null = null;
  private popoverListenerTimer: ReturnType<typeof setTimeout> | null = null;
  private templateBtn: HTMLButtonElement | null;
  private scopeAttr = SCOPE_ATTR;
  private state: DockState;
  private handlers: DockHandlers;
  private snapshots: SnapshotMeta[] = [];
  private editingZoom = false;

  constructor(panel: HTMLElement, state: DockState, handlers: DockHandlers) {
    this.handlers = handlers;
    this.state = state;
    this.templateBtn = panel.querySelector<HTMLButtonElement>(".panel-file-head-actions button.ui-button");
    const scope = this.templateBtn
      ? Array.from(this.templateBtn.attributes).find((a) => a.name.startsWith("data-v-"))
      : undefined;
    if (scope) this.scopeAttr = scope.name;
    this.element = document.createElement("div");
    this.element.className = "kfp-dock";
    this.element.style.display = "none";
    panel.appendChild(this.element);
    this.render();
  }

  private icon(name: IconName): string {
    return `<svg ${this.scopeAttr} viewBox="0 0 24 24" width="16" height="16" class="ui-button__icon" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="${ICON_PATHS[name]}"/></svg>`;
  }

  setState(next: Partial<DockState>) {
    this.editingZoom = false;
    this.state = { ...this.state, ...next };
    this.closePopover();
    this.render();
  }

  update(state: DockState, handlers: DockHandlers) {
    this.handlers = handlers;
    this.setState(state);
  }

  refreshLabels() {
    this.editingZoom = false;
    this.render();
  }

  fit() {
    const el = this.element;
    if (el.style.display === "none" || !el.isConnected) return;
    el.classList.remove("is-compact");
    const children = Array.from(el.children).filter((child) => !child.classList.contains("kfp-dock-popover"));
    if (children.length === 0) return;
    const style = getComputedStyle(el);
    const gap = Number.parseFloat(style.columnGap || style.gap) || 0;
    const padding = (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0);
    const border = (Number.parseFloat(style.borderLeftWidth) || 0) + (Number.parseFloat(style.borderRightWidth) || 0);
    const content = children.reduce((sum, child) => sum + child.getBoundingClientRect().width, 0) + gap * Math.max(0, children.length - 1);
    const maxWidth = Number.parseFloat(el.style.maxWidth);
    const fallback = (el.parentElement?.getBoundingClientRect().width ?? 0) - 24;
    const available = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : fallback;
    if (available <= 0) return;
    if (content + padding + border > available + 0.5) el.classList.add("is-compact");
  }

  setZoom(scale: number, mode: PresetZoomMode | "custom") {
    this.state.zoomLabel = `${Math.round(scale * 100)}%`;
    this.state.zoomMode = mode;
    if (this.editingZoom) return;
    const el = this.element.querySelector<HTMLElement>(".kfp-dock-zoom-label");
    if (el) {
      el.textContent = this.state.zoomLabel;
      this.fit();
    } else this.render();
  }

  private makeButton(
    label: string,
    icon: string,
    onClick: () => void,
    extraClass = "",
    iconOnly = false,
  ): HTMLButtonElement {
    const btn = this.templateBtn
      ? (this.templateBtn.cloneNode(true) as HTMLButtonElement)
      : document.createElement("button");
    btn.setAttribute(this.scopeAttr, "");
    btn.className = `ui-button ui-button--secondary ui-button--xs has-icon kfp-dock-btn`;
    if (extraClass) btn.classList.add(extraClass);
    btn.removeAttribute("style");
    btn.removeAttribute("disabled");
    btn.removeAttribute("aria-busy");
    btn.type = "button";
    btn.setAttribute("aria-label", label);
    btn.title = label;
    btn.innerHTML = `<span ${this.scopeAttr} class="ui-button__content">${icon}${iconOnly ? "" : `<span class="kfp-dock-label">${label}</span>`}</span>`;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      onClick();
    });
    return btn;
  }

  private render() {
    this.closePopover();
    this.element.replaceChildren();
    if (this.state.diffActive) {
      this.element.classList.add("is-diff");
      const summary = this.makeButton(
        t("switchHistory"),
        "",
        () => {
          void this.toggleHistoryPopover();
        },
        "kfp-dock-summary",
      );
      summary.innerHTML = `<span ${this.scopeAttr} class="ui-button__content"><span class="kfp-dock-stat-ins">+${this.state.diffIns ?? 0}</span><span class="kfp-dock-stat-del">−${this.state.diffDel ?? 0}</span>${this.icon("chevron")}</span>`;
      summary.title = t("comparingTitle", { label: this.state.diffLabel ?? "" });
      this.element.append(
        summary,
        this.makeButton(t("exportRedline"), this.icon("download"), () => this.handlers.onExport()),
        this.makeButton(t("exitDiff"), this.icon("close"), () => {
          this.handlers.onExitDiff();
        }, "kfp-dock-close", true),
      );
      const exportBtn = this.element.querySelector<HTMLButtonElement>(".kfp-dock-btn:nth-child(2)");
      if (exportBtn) {
        exportBtn.title = t("exportRedlineTitle");
      }
      this.element.appendChild(this.makeZoomGroup());
      this.fit();
      return;
    }

    this.element.classList.remove("is-diff");
    this.element.appendChild(
      this.makeButton(t("refresh"), this.icon("refresh"), () => {
        void this.handlers.onRefresh();
      }),
    );

    if (this.state.kind === "docx") {
      this.element.appendChild(
        this.makeSplitButton(t("compare"), this.icon("diff"), () => {
          void this.handlers.onQuickCompare();
        }, () => {
          void this.toggleHistoryPopover();
        }, t("comparePrevTitle"), t("history")),
      );
    }

    this.element.appendChild(this.makeSplitButton(t("open"), this.icon("open"), () => this.handlers.onOpenExternal(), () => {
      void this.toggleOpenWithPopover();
    }, t("openWith"), t("openWith")));

    if (this.state.kind === "docx") {
      this.element.appendChild(this.makeZoomGroup());
    }
    this.fit();
  }

  private makeZoomGroup(): HTMLElement {
    const group = document.createElement("div");
    group.className = "kfp-dock-zoom";
    const out = this.makeButton(t("zoomOut"), this.icon("minus"), () => {
      this.editingZoom = false;
      this.closePopover();
      this.handlers.onZoomOut();
    }, "", true);

    if (this.editingZoom) {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "kfp-dock-zoom-input";
      input.value = this.state.zoomLabel ?? "100%";
      input.setAttribute("aria-label", t("zoomInputLabel"));
      input.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          this.commitZoomInput(input.value);
        } else if (e.key === "Escape") {
          e.preventDefault();
          this.editingZoom = false;
          this.closePopover();
          this.render();
        }
      });
      input.addEventListener("click", (e) => e.stopPropagation());
      group.append(out, input);
    } else {
      const label = this.makeButton(t("zoomOptions"), "", () => this.startZoomEdit(), "kfp-dock-zoom-label");
      label.textContent = this.state.zoomLabel ?? "100%";
      label.title = t("zoomOptionsTitle");
      group.append(out, label);
    }

    const inn = this.makeButton(t("zoomIn"), this.icon("plus"), () => {
      this.editingZoom = false;
      this.closePopover();
      this.handlers.onZoomIn();
    }, "", true);
    group.append(inn);
    return group;
  }

  private startZoomEdit() {
    if (this.editingZoom) return;
    this.closePopover();
    this.editingZoom = true;
    this.render();
    const input = this.element.querySelector<HTMLInputElement>(".kfp-dock-zoom-input");
    input?.focus();
    input?.select();
    this.openZoomPopover();
  }

  private commitZoomInput(raw: string) {
    if (!this.editingZoom) return;
    this.editingZoom = false;
    this.closePopover();
    this.render();
    const parsed = Number.parseFloat(raw.replace(/%/g, "").trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      this.handlers.onZoomCustom(Math.min(500, Math.max(10, parsed)) / 100);
    } else {
      this.handlers.onZoomMode("fit-width");
    }
  }

  private openZoomPopover() {
    const pop = document.createElement("div");
    pop.className = "kfp-dock-popover kfp-dock-zoom-menu";
    const list = document.createElement("div");
    list.className = "kfp-dock-popover-list";

    const options: Array<{ kind: PresetZoomMode; label: string }> = [
      { kind: "fit-width", label: t("fitWidth") },
      { kind: "fit-page", label: t("fitPage") },
      { kind: "actual", label: t("actualSize") },
    ];
    for (const opt of options) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "kfp-dock-history-item";
      const active = this.state.zoomMode === opt.kind;
      row.innerHTML = `<span>${opt.label}</span><span class="kfp-dock-zoom-check">${active ? this.icon("check") : ""}</span>`;
      row.addEventListener("mousedown", (e) => e.preventDefault());
      row.addEventListener("click", () => {
        this.editingZoom = false;
        this.closePopover();
        this.handlers.onZoomMode(opt.kind);
      });
      list.appendChild(row);
    }
    pop.appendChild(list);
    this.element.appendChild(pop);
    this.popover = pop;

    this.scheduleOutsideListener(pop);
  }

  private scheduleOutsideListener(pop: HTMLElement) {
    if (this.popoverListenerTimer !== null) clearTimeout(this.popoverListenerTimer);
    this.popoverListenerTimer = setTimeout(() => {
      this.popoverListenerTimer = null;
      if (this.popover !== pop || !this.element.isConnected) return;
      document.addEventListener("mousedown", this.onOutside, { capture: true });
    }, 0);
  }

  private makeSplitButton(
    label: string,
    icon: string,
    onMain: () => void,
    onArrow: () => void,
    mainTitle: string,
    arrowLabel: string,
  ): HTMLElement {
    const group = document.createElement("div");
    group.className = "kfp-dock-split";
    const main = this.makeButton(label, icon, onMain, "kfp-dock-split-main");
    main.title = mainTitle;
    const arrow = this.makeButton(arrowLabel, this.icon("chevron"), onArrow, "kfp-dock-arrow", true);
    arrow.setAttribute("aria-haspopup", "menu");
    group.append(main, arrow);
    return group;
  }

  private async toggleOpenWithPopover() {
    this.editingZoom = false;
    if (this.popover) {
      this.closePopover();
      return;
    }
    const pop = document.createElement("div");
    pop.className = "kfp-dock-popover kfp-dock-apps";
    const title = document.createElement("div");
    title.className = "kfp-dock-popover-title";
    title.textContent = t("openWith");
    pop.appendChild(title);

    const list = document.createElement("div");
    list.className = "kfp-dock-popover-list";
    const loading = document.createElement("div");
    loading.className = "kfp-dock-empty";
    loading.textContent = t("openWithLoading");
    list.appendChild(loading);
    pop.appendChild(list);

    this.element.appendChild(pop);
    this.popover = pop;

    const apps: OpenInAppItem[] = await listAppsForFile(this.state.filePath);
    if (this.popover !== pop) return;
    list.replaceChildren();
    const makeRow = (label: string, appId: string) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "kfp-dock-history-item";
      row.textContent = label;
      row.addEventListener("click", () => {
        this.closePopover();
        void openWithApp(appId, this.state.filePath)
          .then((result) => {
            if (!result.ok) {
              this.handlers.onError(result.error ? t("openFailedDetail", { msg: result.error }) : t("openFailed"));
            }
          })
          .catch((error) => this.handlers.onError(t("openFailedDetail", { msg: errorMessage(error) })));
      });
      list.appendChild(row);
    };
    makeRow(t("openWithDefault"), "system");
    if (apps.length > 0) {
      const divider = document.createElement("div");
      divider.className = "kfp-dock-menu-divider";
      list.appendChild(divider);
      for (const app of apps) {
        makeRow(app.label, app.id);
      }
    }

    this.scheduleOutsideListener(pop);
  }

  private async toggleHistoryPopover() {
    this.editingZoom = false;
    if (this.popover) {
      this.closePopover();
      return;
    }
    const pop = document.createElement("div");
    pop.className = "kfp-dock-popover";
    const title = document.createElement("div");
    title.className = "kfp-dock-popover-title";
    title.textContent = t("selectHistory");
    pop.appendChild(title);

    const list = document.createElement("div");
    list.className = "kfp-dock-popover-list";
    const loading = document.createElement("div");
    loading.className = "kfp-dock-empty";
    loading.textContent = t("loading");
    list.appendChild(loading);
    pop.appendChild(list);

    const footer = document.createElement("div");
    footer.className = "kfp-dock-popover-footer";
    const pick = document.createElement("button");
    pick.type = "button";
    pick.textContent = t("pickOtherDocx");
    pick.addEventListener("click", () => {
      this.closePopover();
      this.handlers.onPickFile();
    });
    const clear = document.createElement("button");
    clear.type = "button";
    clear.textContent = t("clearHistory");
    clear.addEventListener("click", async () => {
      try {
        await clearSnapshots(this.state.filePath);
        this.snapshots = [];
        this.renderPopoverList(list);
      } catch (error) {
        this.handlers.onError(t("actionFailed", { msg: errorMessage(error) }));
      }
    });
    footer.append(pick, clear);
    pop.appendChild(footer);

    this.element.appendChild(pop);
    this.popover = pop;
    this.snapshots = await listSnapshots(this.state.filePath);
    if (this.popover === pop) this.renderPopoverList(list);

    this.scheduleOutsideListener(pop);
  }

  private async compareWithSnapshot(item: SnapshotMeta) {
    const bytes = await loadSnapshotBytes(item.id);
    if (!bytes) {
      this.handlers.onError(t("snapshotMissing"));
      return;
    }
    const time = formatTimestamp(item.createdAt);
    await this.handlers.onCompareWith(bytes, item.createdAt, time);
  }

  private renderPopoverList(list: HTMLElement) {
    list.replaceChildren();
    const visible = this.snapshots.filter(
      (item) => !this.state.currentHash || item.hash !== this.state.currentHash,
    );
    if (visible.length === 0) {
      const empty = document.createElement("div");
      empty.className = "kfp-dock-empty";
      empty.textContent = t("historyEmpty");
      list.appendChild(empty);
      return;
    }
    for (const item of visible) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "kfp-dock-history-item";
      const time = formatTimestamp(item.createdAt);
      const timeSpan = document.createElement("span");
      timeSpan.className = "kfp-dock-history-time";
      timeSpan.textContent = time;
      const sizeSpan = document.createElement("span");
      sizeSpan.className = "kfp-dock-history-size";
      sizeSpan.textContent = `${(item.size / 1024).toFixed(1)} KB`;
      row.append(timeSpan, sizeSpan);
      row.addEventListener("click", () => {
        this.closePopover();
        void this.compareWithSnapshot(item);
      });
      list.appendChild(row);
    }
  }

  private onOutside = (e: MouseEvent) => {
    if (this.popover && !this.element.contains(e.target as Node)) {
      if (this.editingZoom) {
        const input = this.element.querySelector<HTMLInputElement>(".kfp-dock-zoom-input");
        this.commitZoomInput(input?.value ?? "");
      } else {
        this.closePopover();
      }
    }
  };

  async showHistoryPopover() {
    if (this.popover) return;
    await this.toggleHistoryPopover();
  }

  closePopover() {
    if (this.popoverListenerTimer !== null) {
      clearTimeout(this.popoverListenerTimer);
      this.popoverListenerTimer = null;
    }
    this.popover?.remove();
    this.popover = null;
    document.removeEventListener("mousedown", this.onOutside, { capture: true });
  }

  destroy() {
    this.closePopover();
    this.element.remove();
  }
}
