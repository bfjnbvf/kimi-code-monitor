import { openFileInApp, type OpenFileResult } from "./file-loader";

export interface OpenInAppItem {
  id: string;
  label: string;
}

const EXCLUDED_IDS = new Set([
  "finder",
  "explorer",
  "file-manager",
  "terminal",
  "iterm",
  "ghostty",
  "warp",
  "kitty",
  "windows-terminal",
  "git-bash",
]);

let cachedCatalog: OpenInAppItem[] | null = null;

function sanitizeApps(list: unknown): OpenInAppItem[] {
  if (!Array.isArray(list)) return [];
  const result: OpenInAppItem[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const { id, label } = item as { id?: unknown; label?: unknown };
    if (typeof id !== "string" || typeof label !== "string") continue;
    if (EXCLUDED_IDS.has(id)) continue;
    result.push({ id, label });
  }
  return result;
}

export async function listAppsForFile(filePath: string): Promise<OpenInAppItem[]> {
  const desktop = (window as unknown as {
    kimiDesktop?: { listOpenInApps?: (path?: string) => Promise<unknown> };
  }).kimiDesktop;
  if (typeof desktop?.listOpenInApps === "function") {
    try {
      const list = sanitizeApps(await desktop.listOpenInApps(filePath));
      if (list.length > 0) return list;
    } catch {
      // fall through to cached catalog
    }
    if (!cachedCatalog) {
      try {
        cachedCatalog = sanitizeApps(await desktop.listOpenInApps());
      } catch {
        cachedCatalog = [];
      }
    }
  }
  return cachedCatalog ?? [];
}

export async function openWithApp(appId: string, filePath: string): Promise<OpenFileResult> {
  return openFileInApp(appId, filePath);
}
