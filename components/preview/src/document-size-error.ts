export class DocumentSizeError extends Error {
  readonly size: number;
  readonly requiresConfirmation: boolean;
  readonly archiveLimit: boolean;
  constructor(size: number, requiresConfirmation: boolean, archiveLimit = false) {
    super(requiresConfirmation ? "large document requires confirmation" : archiveLimit ? "archive exceeds preview limits" : "document exceeds preview limit");
    this.name = "DocumentSizeError";
    this.size = size;
    this.requiresConfirmation = requiresConfirmation;
    this.archiveLimit = archiveLimit;
  }
}
