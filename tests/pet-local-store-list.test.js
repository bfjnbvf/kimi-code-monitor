import test from 'node:test';
import assert from 'node:assert/strict';

function makeFakeIndexedDB() {
  const databases = new Map();

  class FakeStore {
    constructor(name) {
      this.name = name;
      this.records = [];
      this.getAllCalls = 0;
      this.cursorCalls = 0;
      this.dataUrlReads = 0;
      this.cursorEnabled = true;
    }
    _req(result) {
      const req = { result };
      queueMicrotask(() => req.onsuccess?.({ target: req }));
      return req;
    }
    put(record) {
      const idx = this.records.findIndex((r) => r.id === record.id);
      if (idx >= 0) this.records[idx] = record;
      else this.records.push(record);
      return this._req(record.id);
    }
    getAll() {
      this.getAllCalls += 1;
      return this._req(this.records.slice());
    }
    openCursor() {
      this.cursorCalls += 1;
      const req = {};
      let index = 0;
      const step = () => {
        queueMicrotask(() => {
          if (index >= this.records.length) {
            req.result = null;
            req.onsuccess?.({ target: req });
            return;
          }
          const record = this.records[index];
          index += 1;
          const store = this;
          req.result = {
            value: new Proxy(record, {
              get(target, prop, receiver) {
                if (prop === 'dataUrl') store.dataUrlReads += 1;
                return Reflect.get(target, prop, receiver);
              }
            }),
            continue: step
          };
          req.onsuccess?.({ target: req });
        });
      };
      step();
      return req;
    }
    get(id) {
      return this._req(this.records.find((r) => r.id === id));
    }
    delete(id) {
      this.records = this.records.filter((r) => r.id !== id);
      return this._req(undefined);
    }
  }

  class FakeDb {
    constructor(name, version) {
      this.name = name;
      this.version = version;
      this._storeMap = new Map();
      this.objectStoreNames = { contains: (n) => this._storeMap.has(n) };
    }
    createObjectStore(name) {
      const store = new FakeStore(name);
      this._storeMap.set(name, store);
      return store;
    }
    transaction(_stores, _mode) {
      return { objectStore: (name) => this._storeMap.get(name) };
    }
    close() {}
  }

  return {
    open(name, version) {
      const req = {};
      queueMicrotask(() => {
        let db = databases.get(name);
        let upgraded = false;
        if (!db) {
          db = new FakeDb(name, version || 1);
          databases.set(name, db);
          upgraded = true;
        }
        if (version && version > db.version) {
          db.version = version;
          upgraded = true;
        }
        req.result = db;
        if (upgraded) req.onupgradeneeded?.({ target: req });
        req.onsuccess?.({ target: req });
      });
      return req;
    },
    databases: async () => Array.from(databases.values()).map((d) => ({ name: d.name, version: d.version })),
    _petStore: () => databases.get('kimi-code-monitor-pets')._storeMap.get('pets')
  };
}

const fakeIndexedDB = makeFakeIndexedDB();
globalThis.indexedDB = fakeIndexedDB;
globalThis.chrome = {
  storage: {
    local: {
      get: async () => ({ 'kimi-statusbar.petStoreReady': true }),
      set: async () => {},
      remove: async () => {}
    }
  }
};

const store = await import('../src/pet/store.js');

async function seed(records) {
  await store.list();
  const petStore = fakeIndexedDB._petStore();
  petStore.records = records;
  petStore.getAllCalls = 0;
  petStore.cursorCalls = 0;
  petStore.dataUrlReads = 0;
  petStore.cursorEnabled = true;
}

test('pet list：游标逐条投影元数据，不读取 dataUrl、不调用 getAll，保持返回结构与排序', async () => {
  const bigDataUrl = `data:image/webp;base64,${'A'.repeat(3 * 1024 * 1024)}`;
  await seed([
    { id: 'pet-b', name: 'B', author: 'bob', source: 'petdex.dev', dataUrl: bigDataUrl, addedAt: 200 },
    { id: 'pet-a', name: 'A', author: 'alice', source: 'awesome-codex-pet', dataUrl: bigDataUrl, addedAt: 100 },
    { id: 'pet-c', name: 'C', author: '', source: 'codex-pets.net', dataUrl: bigDataUrl, addedAt: 300 }
  ]);

  const list = await store.list();
  assert.equal(fakeIndexedDB._petStore().cursorCalls, 1, '应使用 openCursor 逐条读取');
  assert.equal(fakeIndexedDB._petStore().getAllCalls, 0, 'list 不应调用 getAll 聚合全部图集');
  assert.equal(fakeIndexedDB._petStore().dataUrlReads, 0, 'list 不应访问任何记录的 dataUrl 字段');
  assert.deepEqual(list, [
    { id: 'pet-a', name: 'A', author: 'alice', source: 'awesome-codex-pet', addedAt: 100 },
    { id: 'pet-b', name: 'B', author: 'bob', source: 'petdex.dev', addedAt: 200 },
    { id: 'pet-c', name: 'C', author: '', source: 'codex-pets.net', addedAt: 300 }
  ]);
  for (const item of list) {
    assert.deepEqual(Object.keys(item), ['id', 'name', 'author', 'source', 'addedAt']);
  }
});

test('pet list：无 openCursor 环境下回退投影仍不保留 dataUrl 且排序一致', async () => {
  await seed([
    { id: 'pet-2', name: 'Second', author: 'b', source: 's', dataUrl: 'data:image/webp;B', addedAt: 20 },
    { id: 'pet-1', name: 'First', author: 'a', source: 's', dataUrl: 'data:image/webp;A', addedAt: 10 }
  ]);
  const petStore = fakeIndexedDB._petStore();
  petStore.openCursor = undefined;
  const list = await store.list();
  assert.equal(petStore.getAllCalls, 1);
  assert.deepEqual(list.map((p) => p.id), ['pet-1', 'pet-2']);
  assert.ok(list.every((p) => !('dataUrl' in p)));
});

test('pet get / add / remove：完整图集读取与增删行为保持不变', async () => {
  await seed([]);
  const id = await store.add({ name: 'New Pet', author: 'author', source: 'petdex.dev', dataUrl: 'data:image/webp;FULL' });
  const record = await store.get(id);
  assert.equal(record.dataUrl, 'data:image/webp;FULL');
  assert.equal(record.name, 'New Pet');
  const list = await store.list();
  assert.deepEqual(list, [{ id, name: 'New Pet', author: 'author', source: 'petdex.dev', addedAt: record.addedAt }]);
  await store.remove(id);
  assert.equal(await store.get(id), undefined);
  assert.deepEqual(await store.list(), []);
});
