type Listener = (...args: unknown[]) => void;

export class Readable {
  private listeners = new Map<string, Listener[]>();
  private started = false;

  on(event: string, cb: Listener): this {
    const list = this.listeners.get(event) ?? [];
    list.push(cb);
    this.listeners.set(event, list);
    if (!this.started) {
      this.started = true;
      queueMicrotask(() => this._read());
    }
    return this;
  }

  push(chunk: unknown): void {
    if (chunk === null || chunk === undefined) {
      for (const cb of this.listeners.get("end") ?? []) cb();
      return;
    }
    for (const cb of this.listeners.get("data") ?? []) cb(chunk);
    queueMicrotask(() => this._read());
  }

  _read(): void {
    // implemented by StorageStream in word-extractor
  }
}
