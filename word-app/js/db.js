// IndexedDB 存储层（v2：新增 logs 每日学习记录，支持单事务批量删除与合并恢复）
const DB_NAME = 'shici-db';
const DB_VERSION = 2;

let dbPromise = null;

export const STORES = {
  BOOKS: 'books',
  ENTRIES: 'entries',
  META: 'meta',
  LOGS: 'logs',
};

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORES.BOOKS)) {
        const s = db.createObjectStore(STORES.BOOKS, { keyPath: 'id', autoIncrement: true });
        s.createIndex('createdAt', 'createdAt');
      }
      if (!db.objectStoreNames.contains(STORES.ENTRIES)) {
        const s = db.createObjectStore(STORES.ENTRIES, { keyPath: 'id', autoIncrement: true });
        s.createIndex('bookId', 'bookId');
      }
      if (!db.objectStoreNames.contains(STORES.META)) {
        db.createObjectStore(STORES.META, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORES.LOGS)) {
        db.createObjectStore(STORES.LOGS, { keyPath: 'date' });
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
  if (!values.length) return Promise.resolve(0);
  return openDB().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(store, 'readwrite');
    const s = t.objectStore(store);
    for (const v of values) s.put(stripKey(v));
    t.oncomplete = () => resolve(values.length);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

// 批量删除（单事务）
export function bulkDelete(store, keys) {
  if (!keys.length) return Promise.resolve(0);
  return openDB().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(store, 'readwrite');
    const s = t.objectStore(store);
    for (const k of keys) s.delete(k);
    t.oncomplete = () => resolve(keys.length);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

// 单事务删除单词本及其下所有词条
export async function deleteBookWithEntries(bookId) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction([STORES.BOOKS, STORES.ENTRIES], 'readwrite');
    const entryStore = t.objectStore(STORES.ENTRIES);
    const idx = entryStore.index('bookId');
    const req = idx.getAllKeys(bookId);
    req.onsuccess = () => {
      for (const k of (req.result || [])) entryStore.delete(k);
      t.objectStore(STORES.BOOKS).delete(bookId);
    };
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

// 清空并重建所有数据（全量覆盖恢复）
export async function replaceAll({ books, entries, logs = null, settings = null }) {
  const db = await openDB();
  const storeNames = [STORES.BOOKS, STORES.ENTRIES, STORES.LOGS, STORES.META];
  await new Promise((resolve, reject) => {
    const t = db.transaction(storeNames, 'readwrite');
    t.objectStore(STORES.BOOKS).clear();
    t.objectStore(STORES.ENTRIES).clear();
    for (const b of books) t.objectStore(STORES.BOOKS).put(b);
    for (const e of entries) t.objectStore(STORES.ENTRIES).put(e);
    if (Array.isArray(logs)) {
      t.objectStore(STORES.LOGS).clear();
      for (const l of logs) {
        if (l && Number.isFinite(l.date)) t.objectStore(STORES.LOGS).put(l);
      }
    }
    if (settings && typeof settings === 'object') {
      t.objectStore(STORES.META).put({ key: 'settings', value: settings });
    }
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

// 每日学习日志增量写入（单事务原子读写）
export async function recordDailyLog(date, { rating = 'good', isNew = false, delta = 1 } = {}) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORES.LOGS, 'readwrite');
    const s = t.objectStore(STORES.LOGS);
    const req = s.get(date);
    req.onsuccess = () => {
      const cur = req.result || { date, reviewed: 0, pass: 0, hard: 0, fail: 0, newLearned: 0 };
      cur.reviewed = Math.max(0, (cur.reviewed || 0) + delta);
      if (rating === 'good') cur.pass = Math.max(0, (cur.pass || 0) + delta);
      else if (rating === 'hard') cur.hard = Math.max(0, (cur.hard || 0) + delta);
      else cur.fail = Math.max(0, (cur.fail || 0) + delta);
      if (isNew) cur.newLearned = Math.max(0, (cur.newLearned || 0) + delta);
      s.put(cur);
    };
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

export function entriesOfBook(bookId) {
  return openDB().then((db) => new Promise((resolve, reject) => {
    const t = db.transaction(STORES.ENTRIES, 'readonly');
    const idx = t.objectStore(STORES.ENTRIES).index('bookId');
    const r = idx.getAll(bookId);
    r.onsuccess = () => resolve(r.result || []);
    r.onerror = () => reject(r.error);
  }));
}
