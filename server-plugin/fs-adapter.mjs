/**
 * Cross-platform Node.js filesystem adapter & baseline state store
 * for vanilla SillyTavern Server Plugin mode (Windows / macOS / Linux / Docker / Termux).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
    ENTITY_TYPES,
    avatarToCharacterDir,
    isBinaryEntityType,
    makeLogicalKey,
    stripJsonlExt,
} from '../core/protocol.js';

/**
 * Safely write a UTF-8 string or binary Uint8Array atomically across Windows, macOS, and Linux.
 * @param {string} filePath
 * @param {string | Uint8Array} content
 */
export async function writeFileAtomic(filePath, content) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    if (content instanceof Uint8Array) {
        await fs.writeFile(tmpPath, content);
    } else {
        await fs.writeFile(tmpPath, content, 'utf8');
    }
    await fs.rename(tmpPath, filePath);
}

/**
 * Prevent path traversal when mapping logical names to disk paths.
 * @param {string} baseDir
 * @param {...string} parts
 * @returns {string}
 */
function resolveSafe(baseDir, ...parts) {
    const resolvedBase = path.resolve(baseDir);
    const resolvedTarget = path.resolve(resolvedBase, ...parts);
    const rel = path.relative(resolvedBase, resolvedTarget);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        throw new Error(`Unsafe path rejected: ${parts.join('/')}`);
    }
    return resolvedTarget;
}

/**
 * Check whether a directory exists.
 * @param {string} dirPath
 * @returns {Promise<boolean>}
 */
async function dirExists(dirPath) {
    try {
        const st = await fs.stat(dirPath);
        return st.isDirectory();
    } catch {
        return false;
    }
}

export class FsLocalAdapter {
    /**
     * @param {string} userDataDir Path to `data/<userHandle>/`
     */
    constructor(userDataDir) {
        this.userDataDir = path.resolve(userDataDir);
        this.chatsDir = path.join(this.userDataDir, 'chats');
        this.groupsDir = path.join(this.userDataDir, 'groups');
        this.groupChatsDir = path.join(this.userDataDir, 'group chats');
        this.worldsDir = path.join(this.userDataDir, 'worlds');
        this.charactersDir = path.join(this.userDataDir, 'characters');
    }

    /**
     * List available character directory stems derived from `characters/*`.
     * @returns {Promise<Set<string>>}
     */
    async listAvailableCharacters() {
        const result = new Set();
        if (!(await dirExists(this.charactersDir))) return result;
        const entries = await fs.readdir(this.charactersDir, { withFileTypes: true });
        for (const ent of entries) {
            if (!ent.isFile()) continue;
            if (!/\.(png|json|charx|webp)$/i.test(ent.name)) continue;
            result.add(avatarToCharacterDir(ent.name));
        }
        return result;
    }

    /**
     * Resolve disk path for an item descriptor or manifest entry.
     * @param {{ type: string, meta: Record<string, any> }} item
     * @returns {string}
     */
    _pathFor(item) {
        switch (item.type) {
            case ENTITY_TYPES.CHARACTER:
                return resolveSafe(this.charactersDir, item.meta.avatar);
            case ENTITY_TYPES.CHAT:
                return resolveSafe(this.chatsDir, item.meta.characterDir, `${item.meta.chatName}.jsonl`);
            case ENTITY_TYPES.GROUP:
                return resolveSafe(this.groupsDir, `${item.meta.groupId}.json`);
            case ENTITY_TYPES.GROUP_CHAT:
                return resolveSafe(this.groupChatsDir, `${item.meta.chatId}.jsonl`);
            case ENTITY_TYPES.WORLD:
                return resolveSafe(this.worldsDir, `${item.meta.name}.json`);
            default:
                throw new Error(`Unsupported entity type: ${item.type}`);
        }
    }

    /**
     * Enumerate local files with fast `size|mtimeMs` signatures for zero-read incremental scans.
     * @param {{ includeCharacters?: boolean, includeChats?: boolean, includeGroups?: boolean, includeWorlds?: boolean }} [opts]
     * @returns {Promise<import('../core/sync-engine.js').LocalItemDescriptor[]>}
     */
    async listItems(opts = {}) {
        const includeCharacters = opts.includeCharacters ?? false;
        const includeChats = opts.includeChats ?? true;
        const includeGroups = opts.includeGroups ?? true;
        const includeWorlds = opts.includeWorlds ?? true;
        /** @type {import('../core/sync-engine.js').LocalItemDescriptor[]} */
        const items = [];

        if (includeCharacters && (await dirExists(this.charactersDir))) {
            const files = await fs.readdir(this.charactersDir, { withFileTypes: true });
            for (const file of files) {
                if (!file.isFile() || !/\.png$/i.test(file.name)) continue;
                const fullPath = path.join(this.charactersDir, file.name);
                const st = await fs.stat(fullPath);
                const stem = avatarToCharacterDir(file.name);
                const meta = {
                    avatar: file.name,
                    characterDir: stem,
                    name: stem,
                };
                items.push({
                    key: makeLogicalKey(ENTITY_TYPES.CHARACTER, meta),
                    type: ENTITY_TYPES.CHARACTER,
                    meta,
                    quickSig: `${st.size}|${Math.floor(st.mtimeMs)}`,
                    size: st.size,
                    mtime: Math.floor(st.mtimeMs),
                });
            }
        }

        if (includeChats && (await dirExists(this.chatsDir))) {
            const charDirs = await fs.readdir(this.chatsDir, { withFileTypes: true });
            for (const dir of charDirs) {
                if (!dir.isDirectory()) continue;
                const characterDir = dir.name;
                const fullCharDir = path.join(this.chatsDir, characterDir);
                const files = await fs.readdir(fullCharDir, { withFileTypes: true });
                for (const file of files) {
                    if (!file.isFile() || !/\.jsonl$/i.test(file.name)) continue;
                    const chatName = stripJsonlExt(file.name);
                    const fullPath = path.join(fullCharDir, file.name);
                    const st = await fs.stat(fullPath);
                    const meta = {
                        characterDir,
                        avatarUrl: `${characterDir}.png`,
                        chName: characterDir,
                        chatName,
                    };
                    items.push({
                        key: makeLogicalKey(ENTITY_TYPES.CHAT, meta),
                        type: ENTITY_TYPES.CHAT,
                        meta,
                        quickSig: `${st.size}|${Math.floor(st.mtimeMs)}`,
                        size: st.size,
                        mtime: Math.floor(st.mtimeMs),
                    });
                }
            }
        }

        if (includeGroups) {
            if (await dirExists(this.groupsDir)) {
                const files = await fs.readdir(this.groupsDir, { withFileTypes: true });
                for (const file of files) {
                    if (!file.isFile() || !/\.json$/i.test(file.name)) continue;
                    const groupId = file.name.replace(/\.json$/i, '');
                    const fullPath = path.join(this.groupsDir, file.name);
                    const st = await fs.stat(fullPath);
                    let groupName = groupId;
                    try {
                        const raw = JSON.parse(await fs.readFile(fullPath, 'utf8'));
                        if (raw?.name) groupName = String(raw.name);
                    } catch {
                        // Keep groupId as fallback label.
                    }
                    const meta = { groupId, name: groupName };
                    items.push({
                        key: makeLogicalKey(ENTITY_TYPES.GROUP, meta),
                        type: ENTITY_TYPES.GROUP,
                        meta,
                        quickSig: `${st.size}|${Math.floor(st.mtimeMs)}`,
                        size: st.size,
                        mtime: Math.floor(st.mtimeMs),
                    });
                }
            }

            if (await dirExists(this.groupChatsDir)) {
                const files = await fs.readdir(this.groupChatsDir, { withFileTypes: true });
                for (const file of files) {
                    if (!file.isFile() || !/\.jsonl$/i.test(file.name)) continue;
                    const chatId = stripJsonlExt(file.name);
                    const fullPath = path.join(this.groupChatsDir, file.name);
                    const st = await fs.stat(fullPath);
                    const meta = { chatId };
                    items.push({
                        key: makeLogicalKey(ENTITY_TYPES.GROUP_CHAT, meta),
                        type: ENTITY_TYPES.GROUP_CHAT,
                        meta,
                        quickSig: `${st.size}|${Math.floor(st.mtimeMs)}`,
                        size: st.size,
                        mtime: Math.floor(st.mtimeMs),
                    });
                }
            }
        }

        if (includeWorlds && (await dirExists(this.worldsDir))) {
            const files = await fs.readdir(this.worldsDir, { withFileTypes: true });
            for (const file of files) {
                if (!file.isFile() || !/\.json$/i.test(file.name)) continue;
                const name = file.name.replace(/\.json$/i, '');
                const fullPath = path.join(this.worldsDir, file.name);
                const st = await fs.stat(fullPath);
                const meta = { name };
                items.push({
                    key: makeLogicalKey(ENTITY_TYPES.WORLD, meta),
                    type: ENTITY_TYPES.WORLD,
                    meta,
                    quickSig: `${st.size}|${Math.floor(st.mtimeMs)}`,
                    size: st.size,
                    mtime: Math.floor(st.mtimeMs),
                });
            }
        }

        return items;
    }

    /**
     * @param {import('../core/sync-engine.js').LocalItemDescriptor} item
     * @returns {Promise<string | Uint8Array>}
     */
    async readItem(item) {
        const filePath = this._pathFor(item);
        if (isBinaryEntityType(item.type)) {
            const buf = await fs.readFile(filePath);
            return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        }
        return fs.readFile(filePath, 'utf8');
    }

    /**
     * @param {{ key: string, type: import('../core/protocol.js').EntityType, meta: Record<string, any> }} entry
     * @param {string | Uint8Array} content
     * @returns {Promise<import('../core/sync-engine.js').LocalItemDescriptor>}
     */
    async writeItem(entry, content) {
        const filePath = this._pathFor(entry);
        await writeFileAtomic(filePath, content);
        const st = await fs.stat(filePath);
        return {
            key: entry.key,
            type: entry.type,
            meta: entry.meta,
            quickSig: `${st.size}|${Math.floor(st.mtimeMs)}`,
            size: st.size,
            mtime: Math.floor(st.mtimeMs),
        };
    }

    /**
     * @param {{ key: string, type: import('../core/protocol.js').EntityType, meta: Record<string, any> }} entry
     */
    async deleteItem(entry) {
        const filePath = this._pathFor(entry);
        await fs.unlink(filePath).catch(err => {
            if (err.code !== 'ENOENT') throw err;
        });
    }
}

export class FileStateStore {
    /**
     * @param {string} filePath
     * @param {number} [maxLogs=40]
     */
    constructor(filePath, maxLogs = 40) {
        this.filePath = path.resolve(filePath);
        this.maxLogs = maxLogs;
        /** @type {{ baselines: Record<string, any>, logs: any[], lastSyncAt: string, traffic: any } | null} */
        this._cache = null;
    }

    async _load() {
        if (this._cache) return this._cache;
        try {
            const raw = JSON.parse(await fs.readFile(this.filePath, 'utf8'));
            this._cache = {
                baselines: raw?.baselines && typeof raw.baselines === 'object' ? raw.baselines : {},
                logs: Array.isArray(raw?.logs) ? raw.logs : [],
                lastSyncAt: raw?.lastSyncAt || '',
                traffic: raw?.traffic && typeof raw.traffic === 'object' ? raw.traffic : null,
            };
        } catch {
            this._cache = { baselines: {}, logs: [], lastSyncAt: '', traffic: null };
        }
        return this._cache;
    }

    async _save() {
        if (!this._cache) return;
        await writeFileAtomic(this.filePath, JSON.stringify(this._cache, null, 2));
    }

    async getAll() {
        const data = await this._load();
        return { ...data.baselines };
    }

    /**
     * @param {Record<string, any>} records
     */
    async setMany(records) {
        const data = await this._load();
        Object.assign(data.baselines, records);
        await this._save();
    }

    /**
     * @param {string[]} keys
     */
    async removeMany(keys) {
        const data = await this._load();
        for (const k of keys) delete data.baselines[k];
        await this._save();
    }

    /**
     * @param {any} entry
     */
    async appendLog(entry) {
        const data = await this._load();
        const finishedAt = entry.finishedAt || new Date().toISOString();
        data.lastSyncAt = finishedAt;
        data.logs.push({ ...entry, loggedAt: new Date().toISOString() });
        if (data.logs.length > this.maxLogs) {
            data.logs = data.logs.slice(data.logs.length - this.maxLogs);
        }
        await this._save();
    }

    async getLogs() {
        const data = await this._load();
        return [...data.logs];
    }

    async getLastSyncAt() {
        const data = await this._load();
        return data.lastSyncAt || '';
    }

    async getTraffic() {
        const data = await this._load();
        return data.traffic || null;
    }

    /**
     * @param {any} traffic
     */
    async setTraffic(traffic) {
        const data = await this._load();
        data.traffic = traffic || null;
        await this._save();
    }
}
