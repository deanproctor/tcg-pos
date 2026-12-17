/**
 * idbCache.js — Lightweight IndexedDB key-value persistence layer for large caches
 * (live inventory CSV snapshots, Scryfall set index, and Google Sheets Sales History).
 *
 * Gracefully degrades to null/false in restricted or non-browser environments.
 */

const DB_NAME    = "MagickalPosCache";
const DB_VERSION = 1;
const STORE_NAME = "kv";

export const IDB_KEYS = {
  INVENTORY_CSV:   "inventoryCsvSnapshot",
  HISTORY_CACHE:   "salesHistorySnapshot",
  SCRYFALL_SETS:   "scryfallSetsSnapshot",
  MTG_CARD_META:   "mtgCardMetaSnapshot",
  PRICE_BASELINE:  "priceBaselineSnapshot",
  BANLIST_CHANGES: "banlistChangesSnapshot",
  EDHREC_STAPLES:  "edhrecStaplesSnapshot",
};

let _dbPromise = null;

function openDb(idbFactory = globalThis.indexedDB) {
  if (!idbFactory || typeof idbFactory.open !== "function") {
    return Promise.resolve(null);
  }
  if (idbFactory === globalThis.indexedDB && _dbPromise) {
    return _dbPromise;
  }

  const p = new Promise(resolve => {
    try {
      const req = idbFactory.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: "key" });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        if (db && typeof db === "object") {
          db.onversionchange = () => {
            try { db.close?.(); } catch { /* ignore */ }
            if (idbFactory === globalThis.indexedDB) _dbPromise = null;
          };
        }
        resolve(db);
      };
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });

  if (idbFactory === globalThis.indexedDB) {
    _dbPromise = p.then(db => {
      if (!db) _dbPromise = null;
      return db;
    });
  }
  return p;
}

/** Reads a cached value by key, returning `null` if absent or unavailable. */
export async function idbGet(key, { idbFactory = globalThis.indexedDB } = {}) {
  try {
    const db = await openDb(idbFactory);
    if (!db) return null;
    return await new Promise(resolve => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(key);
        req.onsuccess = () => resolve(req.result?.value ?? null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  } catch {
    return null;
  }
}

/** Persists `value` under `key`, returning true on success or false if unavailable. */
export async function idbSet(key, value, { idbFactory = globalThis.indexedDB } = {}) {
  try {
    const db = await openDb(idbFactory);
    if (!db) return false;
    return await new Promise(resolve => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        store.put({ key, value, updatedAt: Date.now() });
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  } catch {
    return false;
  }
}

/** Deletes a single cached entry by key. */
export async function idbDelete(key, { idbFactory = globalThis.indexedDB } = {}) {
  try {
    const db = await openDb(idbFactory);
    if (!db) return false;
    return await new Promise(resolve => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        store.delete(key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  } catch {
    return false;
  }
}

/** Clears all entries in the POS IndexedDB kv store. */
export async function idbClear({ idbFactory = globalThis.indexedDB } = {}) {
  try {
    const db = await openDb(idbFactory);
    if (!db) return false;
    return await new Promise(resolve => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        store.clear();
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  } catch {
    return false;
  }
}
