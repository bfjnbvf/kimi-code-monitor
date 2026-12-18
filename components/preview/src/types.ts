export interface CachedFile {
  bytes: Uint8Array;
}

export interface RenderContext {
  filePath: string;
  bytes: Uint8Array;
  host: HTMLElement;
}

export type RendererKind = "docx" | "doc" | "excel" | "media";

export type Renderer = (ctx: RenderContext) => Promise<void>;
