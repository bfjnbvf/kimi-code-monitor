import { loadEngine } from "../engine";
import { DocumentSizeError } from "../document-size-error";
import { t } from "../i18n";
import { checkZipArchiveLimits } from "../zip-preflight";
import { renderPaginatedHtml } from "./docx";

export interface DiffRenderOptions {
  baseBytes: Uint8Array;
  currentBytes: Uint8Array;
  host: HTMLElement;
  exportFileName?: string;
}

export interface DiffResult {
  insCount: number;
  delCount: number;
  exportDocx: () => void;
}

export async function renderDocxDiff(options: DiffRenderOptions): Promise<DiffResult> {
  const { baseBytes, currentBytes, host } = options;
  for (const input of [baseBytes, currentBytes]) {
    const zipCheck = checkZipArchiveLimits(input);
    if (!zipCheck.ok) {
      if (zipCheck.code === "limit") throw new DocumentSizeError(zipCheck.totalUncompressedBytes ?? input.byteLength, false, true);
      throw new Error(t("archiveInvalid"));
    }
  }
  const engine = await loadEngine();

  const redlineDocx = await engine.compareDocuments(baseBytes, currentBytes, { authorName: t("diffAuthor") });
  const html = await engine.convertDocxToHtml(redlineDocx, {
    paginationMode: engine.PaginationMode.Paginated,
    renderHeadersAndFooters: true,
    renderFootnotesAndEndnotes: true,
    renderTrackedChanges: true,
    showDeletedContent: true,
    showInsertionsAndDeletions: true,
  });

  await renderPaginatedHtml(html, host);

  const pageRoot = host.querySelector("#pagination-container") ?? host;
  const insCount = pageRoot.querySelectorAll("ins").length;
  const delCount = pageRoot.querySelectorAll("del").length;

  return {
    insCount,
    delCount,
    exportDocx: () => {
      const blob = new Blob([redlineDocx as unknown as BlobPart], {
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = options.exportFileName ?? "redline.docx";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    },
  };
}
