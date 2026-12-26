import * as XLSX from "xlsx";
import { t } from "../i18n";
import { DocumentSizeError } from "../document-size-error";
import { checkZipArchiveLimits } from "../zip-preflight";
import type { Renderer } from "../types";

const BATCH_ROWS = 200;
const MAX_ROWS = 5000;
const MAX_COLS = 120;
const MAX_MERGES = 5000;

function colLetter(index: number): string {
  let s = "";
  let n = index + 1;
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

interface SheetView {
  rows: string[][];
  merges: XLSX.Range[];
  colWidths: number[];
  startRow: number;
  startCol: number;
  sheetRows: number;
  sheetCols: number;
  truncated: boolean;
}

function buildSheetView(ws: XLSX.WorkSheet): SheetView {
  let range: XLSX.Range;
  try {
    range = XLSX.utils.decode_range(ws["!ref"] ?? "A1");
  } catch {
    range = { s: { r: 0, c: 0 }, e: { r: 0, c: 0 } };
  }
  const startRow = Math.max(0, range.s.r);
  const startCol = Math.max(0, range.s.c);
  const sheetRows = Math.max(1, range.e.r - startRow + 1);
  const sheetCols = Math.max(1, range.e.c - startCol + 1);
  const rowLimit = Math.min(sheetRows, MAX_ROWS);
  const colLimit = Math.min(sheetCols, MAX_COLS);

  const rows = XLSX.utils.sheet_to_json<string[]>(ws, {
    header: 1,
    raw: false,
    defval: "",
    blankrows: true,
    range: {
      s: { r: startRow, c: startCol },
      e: { r: startRow + rowLimit - 1, c: startCol + colLimit - 1 },
    },
  });

  const rawMerges = (ws["!merges"] ?? []).slice(0, MAX_MERGES);
  const merges: XLSX.Range[] = [];
  for (const m of rawMerges) {
    const s = { r: Math.max(m.s.r, startRow) - startRow, c: Math.max(m.s.c, startCol) - startCol };
    const e = { r: Math.min(m.e.r, startRow + rowLimit - 1) - startRow, c: Math.min(m.e.c, startCol + colLimit - 1) - startCol };
    if (s.r <= e.r && s.c <= e.c && e.r >= 0 && e.c >= 0 && s.r < rowLimit && s.c < colLimit) {
      merges.push({ s, e });
    }
  }

  let maxCols = 1;
  for (const row of rows) if (row.length > maxCols) maxCols = row.length;
  for (const m of merges) if (m.e.c + 1 > maxCols) maxCols = m.e.c + 1;
  maxCols = Math.min(maxCols, MAX_COLS);

  const colWidths: number[] = [];
  for (let c = 0; c < maxCols; c += 1) {
    const wch = ws["!cols"]?.[startCol + c]?.wch;
    if (typeof wch === "number" && wch > 0) {
      colWidths.push(Math.min(Math.max(wch * 7.5 + 12, 64), 360));
    } else {
      let maxLen = 4;
      const scanRows = Math.min(rows.length, 40);
      for (let r = 0; r < scanRows; r += 1) {
        const val = rows[r]?.[c] ?? "";
        const text = String(val);
        let longestLine = 0;
        for (const line of text.split("\n")) if (line.length > longestLine) longestLine = line.length;
        maxLen = Math.max(maxLen, Math.min(longestLine, 42));
      }
      colWidths.push(Math.min(Math.max(maxLen * 7.5 + 20, 64), 340));
    }
  }
  return {
    rows,
    merges,
    colWidths,
    startRow,
    startCol,
    sheetRows,
    sheetCols,
    truncated: rowLimit < sheetRows || colLimit < sheetCols,
  };
}

export const renderExcel: Renderer = async ({ bytes, host }) => {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] < 9 && bytes[3] < 9) {
    const zipCheck = checkZipArchiveLimits(bytes, {
      maxXmlBytes: 32 * 1024 * 1024,
      maxTotalBytes: 128 * 1024 * 1024,
    });
    if (!zipCheck.ok) {
      if (zipCheck.code === "limit") throw new DocumentSizeError(zipCheck.totalUncompressedBytes ?? bytes.byteLength, false, true);
      throw new Error(t("archiveInvalid"));
    }
  }
  const wb = XLSX.read(bytes, { type: "array", cellDates: true });
  if (wb.SheetNames.length === 0) throw new Error(t("excelNoSheets"));

  const views = new Map<number, SheetView>();
  const getView = (idx: number) => {
    if (!views.has(idx)) {
      const name = wb.SheetNames[idx];
      views.set(idx, buildSheetView(wb.Sheets[name]));
    }
    return views.get(idx)!;
  };

  let activeIdx = 0;
  let visibleRows = BATCH_ROWS;
  let rangeLabel = "";
  let metaEl: HTMLElement | null = null;

  const root = document.createElement("div");
  root.className = "kfp-excel";
  host.appendChild(root);

  const render = (resetScroll = false) => {
    const view = getView(activeIdx);
    const sheetName = wb.SheetNames[activeIdx];
    const scrollContainer = host.parentElement;
    const prevScrollTop = resetScroll ? 0 : scrollContainer?.scrollTop ?? 0;

    let totalRows = Math.max(view.rows.length, 1);
    for (const m of view.merges) {
      if (m.e.r + 1 > totalRows) totalRows = m.e.r + 1;
    }
    const shownRows = Math.min(totalRows, visibleRows);

    const spanAt = new Map<string, { rowSpan: number; colSpan: number }>();
    const coveredRanges = new Map<number, Array<[number, number]>>();
    for (const m of view.merges) {
      if (m.s.r >= shownRows) continue;
      const eRow = Math.min(m.e.r, shownRows - 1);
      spanAt.set(`${m.s.r}:${m.s.c}`, { rowSpan: eRow - m.s.r + 1, colSpan: m.e.c - m.s.c + 1 });
      for (let r = m.s.r; r <= eRow; r += 1) {
        const startC = r === m.s.r ? m.s.c + 1 : m.s.c;
        if (startC <= m.e.c) {
          const list = coveredRanges.get(r) ?? [];
          list.push([startC, m.e.c]);
          coveredRanges.set(r, list);
        }
      }
    }
    const isCovered = (r: number, c: number): boolean => {
      const list = coveredRanges.get(r);
      if (!list) return false;
      for (const [a, b] of list) if (c >= a && c <= b) return true;
      return false;
    };

    const colgroup = document.createElement("colgroup");
    const cornerCol = document.createElement("col");
    cornerCol.style.width = "48px";
    colgroup.appendChild(cornerCol);
    for (const w of view.colWidths) {
      const col = document.createElement("col");
      col.style.width = `${w}px`;
      colgroup.appendChild(col);
    }

    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");
    const cornerTh = document.createElement("th");
    cornerTh.className = "kfp-excel-corner";
    cornerTh.textContent = "#";
    headRow.appendChild(cornerTh);
    view.colWidths.forEach((_, c) => {
      const th = document.createElement("th");
      th.textContent = colLetter(view.startCol + c);
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);

    const tbody = document.createElement("tbody");
    for (let r = 0; r < shownRows; r += 1) {
      const tr = document.createElement("tr");
      const rowTh = document.createElement("th");
      rowTh.className = "kfp-excel-rownum";
      rowTh.textContent = String(view.startRow + r + 1);
      tr.appendChild(rowTh);

      for (let c = 0; c < view.colWidths.length; c += 1) {
        if (isCovered(r, c)) continue;
        const td = document.createElement("td");
        td.dataset.cell = `${sheetName}!${colLetter(view.startCol + c)}${view.startRow + r + 1}`;
        const span = spanAt.get(`${r}:${c}`);
        if (span) {
          if (span.rowSpan > 1) td.rowSpan = span.rowSpan;
          if (span.colSpan > 1) td.colSpan = span.colSpan;
        }
        if (r === 0) td.classList.add("kfp-excel-header-cell");
        td.textContent = view.rows[r]?.[c] ?? "";
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }

    const table = document.createElement("table");
    table.className = "kfp-excel-table";
    table.append(colgroup, thead, tbody);

    const tabs = document.createElement("div");
    tabs.className = "kfp-excel-tabs";
    wb.SheetNames.forEach((name, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `kfp-excel-tab${idx === activeIdx ? " active" : ""}`;
      btn.textContent = name;
      btn.addEventListener("click", () => {
        activeIdx = idx;
        visibleRows = BATCH_ROWS;
        rangeLabel = "";
        render(true);
      });
      tabs.appendChild(btn);
    });

    const meta = document.createElement("span");
    meta.className = "kfp-excel-meta";
    const sizeLabel = t("excelRowsCols", { rows: totalRows, cols: view.colWidths.length });
    const truncatedLabel = view.truncated
      ? ` · ${t("excelTruncated", { rows: view.rows.length, cols: view.colWidths.length })}`
      : "";
    meta.textContent = rangeLabel || `${sizeLabel}${truncatedLabel}`;
    tabs.appendChild(meta);

    const scroller = document.createElement("div");
    scroller.className = "kfp-excel-scroller";
    scroller.appendChild(table);

    if (shownRows < totalRows) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "kfp-excel-more";
      more.textContent = t("excelLoadMore", { shown: shownRows, total: totalRows });
      more.addEventListener("click", () => {
        visibleRows += BATCH_ROWS * 2;
        render(false);
      });
      scroller.appendChild(more);
    }

    root.replaceChildren(tabs, scroller);
    metaEl = meta;
    if (!resetScroll && scrollContainer) scrollContainer.scrollTop = prevScrollTop;
  };

  root.addEventListener("mouseup", () => {
    setTimeout(() => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const node = sel.getRangeAt(0).commonAncestorContainer;
      const el = node instanceof Element ? node : node.parentElement;
      const table = el?.closest(".kfp-excel-table");
      if (!table) return;
      const cells = Array.from(table.querySelectorAll<HTMLElement>("td[data-cell]")).filter((td) =>
        sel.containsNode(td, true),
      );
      if (cells.length > 0) {
        rangeLabel =
          cells.length === 1
            ? cells[0].dataset.cell!
            : t("excelSelectedMany", { count: cells.length, cell: cells[0].dataset.cell! });
        if (metaEl) metaEl.textContent = rangeLabel;
      }
    }, 0);
  });

  render();
};
