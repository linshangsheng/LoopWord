// IndexedDB 存储层
const DB_NAME = 'shici-db';
const DB_VERSION = 1;

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains('books')) {
        const s = db.createObjectStore('books', { keyPath: 'id', autoIncrement: true });
        s.createIndex('createdAt', 'createdAt');
      }
      if (!db.objectStoreNames.contains('entries')) {
        const s = db.createObjectStore('entries', { keyPath: 'id', autoIncrement: true });
        s.createIndex('bookId', 'bookId');
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(store, mode, fn) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    const out = fn(s);
    t.oncomplete = () => resolve(out && out.result !== undefined ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

export function getAll(store) {
  return tx(store, 'readonly', (s) => new Promise((res) => {
    const r = s.getAll();
    r.onsuccess = () => res(r.result);
  })).then((r) => r || []);
}

export function get(store, key) {
  return tx(store, 'readonly', (s) => new Promise((res) => {
    const r = s.get(key);
    r.onsuccess = () => res(r.result);
  }));
}

// 显式 undefined 的自增键会导致 DataError，写入前移除
function stripKey(value) {
  if (value && typeof value === 'object' && 'id' in value && value.id === undefined) {
    const v = { ...value };
    delete v.id;
    return v;
  }
  return value;
}

export function put(store, value) {
  value = stripKey(value);
  return tx(store, 'readwrite', (s) => new Promise((res) => {
    const r = s.put(value);
    r.onsuccess = () => res(r.result);
  }));
}

export function del(store, key) {
  return tx(store, 'readwrite', (s) => s.delete(key));
}

export function clear(store) {
  return tx(store, 'readwrite', (s) => s.clear());
}

// 批量写入（单事务）
export function bulkPut(store, values) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(store, 'readwrite');
    const s = t.objectStore(store);
    for (const v of values) s.put(stripKey(v));
    t.oncomplete = () => resolve(values.length);
    t.onerror = () => reject(t.error);
  }));
}

// 清空并重建所有数据（备份恢复）
export async function replaceAll({ books, entries }) {
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const t = db.transaction(['books', 'entries'], 'readwrite');
    t.objectStore('books').clear();
    t.objectStore('entries').clear();
    for (const b of books) t.objectStore('books').put(b);
    for (const e of entries) t.objectStore('entries').put(e);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  });
}

export function entriesOfBook(bookId) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction('entries', 'readonly');
    const idx = t.objectStore('entries').index('bookId');
    const r = idx.getAll(bookId);
    r.onsuccess = () => resolve(r.result || []);
    r.onerror = () => reject(r.error);
  }));
}

export const STORES = { BOOKS: 'books', ENTRIES: 'entries', META: 'meta' };
