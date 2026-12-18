/**
 * Where a composer's attached files wait to be sent: IndexedDB.
 *
 * sessionStorage would scope them right (this tab, kept through a reload) but
 * holds ~5 MB for the whole origin — one screenshot's base64 can take most of
 * it and leave every other entry unwritable. IndexedDB's quota is a share of
 * the disk, so files go here, scoped to the tab the same way: every key is
 * prefixed with this tab's id, which itself lives in sessionStorage (a reload
 * keeps it, another tab has its own).
 *
 * Entries carry a last-touched time; reads renew it, and opening the database
 * drops whatever has not been touched for a week — closed tabs' drafts and
 * the drafts of rooms and jobs long gone do not accumulate.
 *
 * Every call degrades to "nothing stored" when IndexedDB is unavailable
 * (private modes, tests without it): the caller keeps the draft in memory.
 * Read-write transactions on one store run in the order they were created,
 * so puts and deletes issued in sequence land in sequence.
 */

const DB_NAME = 'runhq-drafts';
const STORE = 'files';
const TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TAB_ID_KEY = 'runhq:draftTabId';

interface Entry {
  k: string;
  v: string;
  t: number;
}

let tabIdCache: string | null = null;

function tabId(): string {
  if (tabIdCache) return tabIdCache;
  let id: string | null = null;
  try {
    id = window.sessionStorage.getItem(TAB_ID_KEY);
    if (!id) {
      id = crypto.randomUUID();
      window.sessionStorage.setItem(TAB_ID_KEY, id);
    }
  } catch {
    // No sessionStorage: this page is its own scope; a reload starts over.
    id = id ?? crypto.randomUUID();
  }
  tabIdCache = id;
  return id;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function prune(db: IDBDatabase): void {
  const tx = db.transaction(STORE, 'readwrite');
  const cursorReq = tx.objectStore(STORE).index('t').openCursor(IDBKeyRange.upperBound(Date.now() - TTL_MS));
  cursorReq.onsuccess = () => {
    const cursor = cursorReq.result;
    if (!cursor) return;
    cursor.delete();
    cursor.continue();
  };
}

function open(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    let req: IDBOpenDBRequest;
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      req = indexedDB.open(DB_NAME, 1);
    } catch {
      return resolve(null);
    }
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE, { keyPath: 'k' });
      store.createIndex('t', 't');
    };
    req.onsuccess = () => {
      const db = req.result;
      try {
        prune(db);
      } catch {
        // Pruning is housekeeping; the store still works.
      }
      resolve(db);
    };
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return dbPromise;
}

/** The stored draft under `key` for this tab, or null (none, expired, or no IndexedDB). */
export async function readDraftFiles(key: string): Promise<string | null> {
  const db = await open();
  if (!db) return null;
  try {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const k = `${tabId()}:${key}`;
    const entry = await request(store.get(k) as IDBRequest<Entry | undefined>);
    if (!entry) return null;
    if (Date.now() - entry.t > TTL_MS) {
      store.delete(k);
      return null;
    }
    // Renew on read.
    store.put({ ...entry, t: Date.now() } satisfies Entry);
    return entry.v;
  } catch {
    return null;
  }
}

/** Store (or, with null, remove) this tab's draft under `key`. Resolves false when it could not be stored. */
export async function writeDraftFiles(key: string, value: string | null): Promise<boolean> {
  const db = await open();
  if (!db) return false;
  try {
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const k = `${tabId()}:${key}`;
    if (value === null) store.delete(k);
    else store.put({ k, v: value, t: Date.now() } satisfies Entry);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

/** Close and forget the connection and tab id — what a reload does. Tests start from it. */
export function resetDraftFileStore(): void {
  void dbPromise?.then((db) => db?.close());
  dbPromise = null;
  tabIdCache = null;
}
