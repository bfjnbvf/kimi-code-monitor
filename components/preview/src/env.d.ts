declare module "*.css" {
  const content: string;
  export default content;
}

declare module "word-extractor/lib/word-ole-extractor" {
  export default class WordOleExtractor {
    extract(reader: unknown): Promise<{
      getBody(): string;
      getFootnotes(): string;
      getEndnotes(): string;
      getHeaders(options?: { includeFooters?: boolean }): string;
      getFooters(): string;
      getAnnotations(): string;
      getTextboxes(options?: { includeHeadersAndFooters?: boolean; includeBody?: boolean }): string;
    }>;
  }
}

declare module "word-extractor/lib/buffer-reader" {
  export default class BufferReader {
    constructor(buffer: unknown);
  }
}
