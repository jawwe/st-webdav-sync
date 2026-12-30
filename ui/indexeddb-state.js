/**
 * IndexedDB baseline & sync log store for the frontend extension.
 * Keeps sync baselines out of SillyTavern's settings.json so settings stay small and fast.
 */

const DB_NAME = 'st_webdav_sync_db';
const DB_VERSION = 1;
const BASELINES_STORE = 'baselines';
const LOGS_STORE = 'logs';
const SECRET_STORAGE_KEY = 'st_webdav_sync_secret_v1';
const MAX_LOGS = 40;

/**
 * Save WebDAV password only in this browser/device's localStorage.
 * @param {string} password
 */
export function saveLocalPassword(password) {
    try {
        if (password) localStorage.setItem(SECRET_STORAGE_KEY, password);
        else localStorage.removeItem(SECRET_STORAGE_KEY);
    } catch {
        // Ignore storage errors in restricted webviews.
    }
}

/**
 * Load WebDAV password from localStorage.
 * @returns {string}
 */
export function loadLocalPassword() {
    try {
        return localStorage.getItem(SECRET_STORAGE_KEY) || '';
    } catch {
        return '';
    }
}

/**
 * Open IndexedDB connection.
 * @returns {Promise<IDBDatabase>}
 */
function openDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(BASELINES_STORE)) {
                db.createObjectStore(BASELINES_STORE, { keyPath: 'key' });
            }
            if (!db.objectStoreNames.contains(LOGS_STORE)) {
                db.createObjectStore(LOGS_STORE, { keyPath: 'id', autoIncrement: true });
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

export class IndexedDbStateStore {
    constructor() {
        /** @type {Promise<IDBDatabase> | null} */
        this._dbPromise = null;
    }

    /**
     * @returns {Promise<IDBDatabase>}
     */
    _db() {
        if (!this._dbPromise) {
            this._dbPromise = openDb();
        }
        return this._dbPromise;
    }

    /**
     * @returns {Promise<Record<string, import('../core/sync-engine.js').BaselineRecord>>}
     */
    async getAll() {
        const db = await this._db();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(BASELINES_STORE, 'readonly');
            const store = tx.objectStore(BASELINES_STORE);
            const req = store.getAll();
            req.onsuccess = () => {
                /** @type {Record<string, any>} */
                const map = {};
                for (const rec of req.result || []) {
                    if (rec?.key) map[rec.key] = rec;
                }
                resolve(map);
            };
            req.onerror = () => reject(req.error);
        });
    }

    /**
     * @param {Record<string, import('../core/sync-engine.js').BaselineRecord>} records
     */
    async setMany(records) {
        const list = Object.values(records || {});
        if (list.length === 0) return;
        const db = await this._db();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(BASELINES_STORE, 'readwrite');
            const store = tx.objectStore(BASELINES_STORE);
            for (const rec of list) {
                store.put(rec);
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    /**
     * @param {string[]} keys
     */
    async removeMany(keys) {
        if (!keys || keys.length === 0) return;
        const db = await this._db();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(BASELINES_STORE, 'readwrite');
            const store = tx.objectStore(BASELINES_STORE);
            for (const k of keys) {
                store.delete(k);
            }
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    /**
     * Clear all stored sync baselines (forces next sync to re-hash local files).
     */
    async clearBaselines() {
        const db = await this._db();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(BASELINES_STORE, 'readwrite');
            tx.objectStore(BASELINES_STORE).clear();
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    }

    /**
     * Append a sync log entry and trim older entries.
     * @param {any} entry
     */
    async appendLog(entry) {
        const db = await this._db();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(LOGS_STORE, 'readwrite');
            const store = tx.objectStore(LOGS_STORE);
            store.add({
                ...entry,
                loggedAt: new Date().toISOString(),
            });
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });

        // Trim old logs asynchronously.
        const logs = await this.getLogs();
        if (logs.length > MAX_LOGS) {
            const toDelete = logs.slice(0, logs.length - MAX_LOGS).map((l) => l.id);
            await new Promise((resolve) => {
                const tx = db.transaction(LOGS_STORE, 'readwrite');
                const store = tx.objectStore(LOGS_STORE);
                for (const id of toDelete) store.delete(id);
                tx.oncomplete = () => resolve();
                tx.onerror = () => resolve();
            });
        }
    }

    /**
     * Get recent logs in chronological order.
     * @returns {Promise<any[]>}
     */
    async getLogs() {
        const db = await this._db();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(LOGS_STORE, 'readonly');
            const req = tx.objectStore(LOGS_STORE).getAll();
            req.onsuccess = () => resolve(req.result || []);
            req.onerror = () => reject(req.error);
        });
    }
}
