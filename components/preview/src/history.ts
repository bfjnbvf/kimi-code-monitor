export interface SnapshotMeta {
  id: string;
  filePath: string;
  name: string;
  hash: string;
  size: number;
  createdAt: number;
}

export interface SnapshotEntry extends SnapshotMeta {
  bytes: ArrayBuffer;
}

const DB_NAME = "kfp-history";
const DB_VERSION = 2;
const STORE_META = "meta";
const STORE_BLOBS = "blobs";
const LEGACY_STORE = "snapshots";
const MAX_PER_FILE = 6;
const MAX_TOTAL_BYTES = 60 * 1024 * 1024;

let dbPromise: Promise<IDBDatabase> | null = null;

function reqGet<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
    return bytes.buffer;
  }
  const copy = bytes.slice();
  return copy.buffer as ArrayBuffer;
}

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    const promise = new Promise<IDBDatabase>((resolve, reject) => {
      let req: IDBOpenDBRequest;
      try {
        req = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (error) {
        reject(error);
        return;
      }
      req.onupgradeneeded = () => {
        const db = req.result;
        const tx = req.transaction;
        if (!db.objectStoreNames.contains(STORE_META)) {
          const meta = db.createObjectStore(STORE_META, { keyPath: "id" });
          meta.createIndex("filePath", "filePath", { unique: false });
          meta.createIndex("createdAt", "createdAt", { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          db.createObjectStore(STORE_BLOBS, { keyPath: "id" });
        }
        // 从 v1（单表 snapshots，含完整 bytes）迁移到元数据与内容分表
        if (db.objectStoreNames.contains(LEGACY_STORE) && tx) {
          const legacy = tx.objectStore(LEGACY_STORE);
          const metaStore = tx.objectStore(STORE_META);
          const blobStore = tx.objectStore(STORE_BLOBS);
          const cursorReq = legacy.openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor) {
              try {
                db.deleteObjectStore(LEGACY_STORE);
              } catch {
                // ignore
              }
              return;
            }
            const value = cursor.value as Partial<SnapshotEntry> | undefined;
            if (value && typeof value.id === "string" && value.bytes) {
              const meta: SnapshotMeta = {
                id: value.id,
                filePath: typeof value.filePath === "string" ? value.filePath : "",
                name: typeof value.name === "string" ? value.name : "",
                hash: typeof value.hash === "string" ? value.hash : "",
                size: typeof value.size === "number" ? value.size : value.bytes.byteLength,
                createdAt: typeof value.createdAt === "number" ? value.createdAt : Date.now(),
              };
              metaStore.put(meta);
              blobStore.put({ id: value.id, bytes: value.bytes });
            }
            cursor.continue();
          };
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error("IndexedDB blocked"));
    });
    dbPromise = promise.catch((error) => {
      dbPromise = null;
      throw error;
    });
  }
  return dbPromise;
}

export async function digestHex(bytes: Uint8Array): Promise<string> {
  const data = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
  const buf = await crypto.subtle.digest("SHA-256", data as unknown as BufferSource);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function pruneInTx(metaStore: IDBObjectStore, blobStore: IDBObjectStore): Promise<void> {
  const all = await reqGet<SnapshotMeta[]>(metaStore.getAll() as IDBRequest<SnapshotMeta[]>);
  all.sort((a, b) => b.createdAt - a.createdAt);
  const keptByFile = new Map<string, number>();
  let keptBytes = 0;
  const toDelete: string[] = [];
  for (const item of all) {
    const keptForFile = keptByFile.get(item.filePath) ?? 0;
    const exceedsFile = keptForFile >= MAX_PER_FILE;
    const exceedsTotal = keptBytes > 0 && keptBytes + item.size > MAX_TOTAL_BYTES;
    if (exceedsFile || exceedsTotal) {
      toDelete.push(item.id);
      continue;
    }
    keptByFile.set(item.filePath, keptForFile + 1);
    keptBytes += item.size;
  }
  for (const id of toDelete) {
    metaStore.delete(id);
    blobStore.delete(id);
  }
}

export async function saveSnapshot(filePath: string, bytes: Uint8Array): Promise<void> {
  try {
    if (!bytes.byteLength || bytes.byteLength > MAX_TOTAL_BYTES) return;
    const db = await openDb();
    const hash = await digestHex(bytes);
    const id = `${filePath}:${hash}`;
    const tx = db.transaction([STORE_META, STORE_BLOBS], "readwrite");
    const metaStore = tx.objectStore(STORE_META);
    const blobStore = tx.objectStore(STORE_BLOBS);
    const existing = await reqGet<SnapshotMeta | undefined>(metaStore.get(id) as IDBRequest<SnapshotMeta | undefined>);
    if (!existing) {
      const meta: SnapshotMeta = {
        id,
        filePath,
        name: filePath.split("/").pop() ?? filePath,
        hash,
        size: bytes.byteLength,
        createdAt: Date.now(),
      };
      metaStore.put(meta);
      blobStore.put({ id, bytes: toArrayBuffer(bytes) });
      await pruneInTx(metaStore, blobStore);
    }
    await txDone(tx);
  } catch (error) {
    console.debug("[kfp] snapshot save skipped", error);
  }
}

export async function listSnapshots(filePath: string): Promise<SnapshotMeta[]> {
  try {
    const db = await openDb();
    const list = await reqGet<SnapshotMeta[]>(
      db.transaction(STORE_META, "readonly").objectStore(STORE_META).index("filePath").getAll(filePath) as IDBRequest<SnapshotMeta[]>,
    );
    return list.sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    return [];
  }
}

export async function loadSnapshotBytes(id: string): Promise<Uint8Array | null> {
  try {
    const db = await openDb();
    const record = await reqGet<{ id: string; bytes?: ArrayBuffer } | undefined>(
      db.transaction(STORE_BLOBS, "readonly").objectStore(STORE_BLOBS).get(id) as IDBRequest<{ id: string; bytes?: ArrayBuffer } | undefined>,
    );
    return record?.bytes ? new Uint8Array(record.bytes) : null;
  } catch {
    return null;
  }
}

export async function clearSnapshots(filePath: string): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction([STORE_META, STORE_BLOBS], "readwrite");
    const metaStore = tx.objectStore(STORE_META);
    const blobStore = tx.objectStore(STORE_BLOBS);
    const keys = await reqGet<IDBValidKey[]>(metaStore.index("filePath").getAllKeys(filePath) as IDBRequest<IDBValidKey[]>);
    for (const key of keys) {
      metaStore.delete(key);
      blobStore.delete(key);
    }
    await txDone(tx);
  } catch (error) {
    console.debug("[kfp] snapshot clear failed", error);
    throw error;
  }
}

export async function clearAllSnapshots(): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction([STORE_META, STORE_BLOBS], "readwrite");
    tx.objectStore(STORE_META).clear();
    tx.objectStore(STORE_BLOBS).clear();
    await txDone(tx);
  } catch (error) {
    console.debug("[kfp] all snapshot clear failed", error);
    throw error;
  }
}
