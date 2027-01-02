/**
 * Cross-runtime 3-way WebDAV Sync Engine with:
 * - Zero-PROPFIND single-manifest design
 * - Fast-path incremental hashing via quickSig
 * - Checkpointed resume on Jianguoyun 503 rate limits
 * - Explicit per-item conflict decisions with stale-plan checks
 * - Safe delete protection
 * - Missing character card detection
 * - Soft lock to prevent concurrent manifest corruption
 */

import { gunzipText, gzipText } from './compress.js';
import { sha256Hex, toUint8Array } from './hash.js';
import {
    ENTITY_TYPES,
    LOCK_FILE,
    MANIFEST_FILE,
    avatarToCharacterDir,
    countJsonlMessages,
    createEmptyManifest,
    duplicateChatGroups, parseJsonl, serializeJsonl,
    isBinaryEntityType,
    makeBlobPath,
    makeConflictFileName,
    makeConflictName,
    makeLogicalKey,
} from './protocol.js';
import { addTrafficUsage, mergeTrafficStates } from './traffic.js';
import { WebDavRateLimitError } from './webdav.js';

export class SyncLockError extends Error {
    /**
     * @param {string} message
     * @param {any} lockInfo
     */
    constructor(message, lockInfo) {
        super(message);
        this.name = 'SyncLockError';
        this.lockInfo = lockInfo;
    }
}

/**
 * @typedef {object} LocalItemDescriptor
 * @property {string} key
 * @property {import('./protocol.js').EntityType} type
 * @property {Record<string, any>} meta
 * @property {string} quickSig
 * @property {number} [mtime]
 * @property {number} [msgCount]
 * @property {number} [size]
 */

/**
 * @typedef {object} BaselineRecord
 * @property {string} key
 * @property {import('./protocol.js').EntityType} type
 * @property {string} baseHash
 * @property {string} localHash
 * @property {string} quickSig
 * @property {string} blobPath
 * @property {number} mtime
 * @property {number} msgCount
 * @property {string} lastSyncAt
 */

/**
 * @typedef {object} SyncAction
 * @property {'push' | 'pull' | 'conflict' | 'delete-remote' | 'delete-local' | 'notify' | 'deletion-request' | 'missing-character' | 'noop'} action
 * @property {string} key
 * @property {import('./protocol.js').EntityType} type
 * @property {Record<string, any>} meta
 * @property {LocalItemDescriptor | null} localItem
 * @property {import('./protocol.js').ManifestEntry | null} remoteEntry
 * @property {BaselineRecord | null} baseRecord
 * @property {string | null} localHash
 * @property {string | Uint8Array | null} localContent
 */

/**
 * @param {any} obj
 * @returns {string}
 */
function safeLabel(obj) {
    if (!obj) return '';
    if (obj.avatar && !obj.chatName) return `角色卡 ${obj.name || obj.characterDir || obj.avatar}`;
    if (obj.characterDir && obj.chatName) return `${obj.characterDir} / ${obj.chatName}`;
    if (obj.chatId) return `群聊 ${obj.chatId}`;
    if (obj.groupId) return `群组 ${obj.name || obj.groupId}`;
    if (obj.name) return `世界书 ${obj.name}`;
    return JSON.stringify(obj);
}

function countActions(actions) {
    const counts = {
        push: 0,
        pull: 0,
        conflict: 0,
        notify: 0, requests: 0,
        deleteRemote: 0,
        deleteLocal: 0,
        missingCharacter: 0,
        noop: 0,
    };
    for (const a of actions) {
        if (a.action === 'notify') counts.notify++;
        else if (a.action === 'deletion-request') counts.requests++;
        else if (a.action === 'push') counts.push++;
        else if (a.action === 'pull') counts.pull++;
        else if (a.action === 'conflict') counts.conflict++;
        else if (a.action === 'delete-remote') counts.deleteRemote++;
        else if (a.action === 'delete-local') counts.deleteLocal++;
        else if (a.action === 'missing-character') counts.missingCharacter++;
        else counts.noop++;
    }
    return counts;
}

function isCopy(item) {
    return /\[conflict-\d{8}-\d{6}\](?:\.png)?$/i.test(safeLabel(item.meta));
}

// A deletion notice is advisory. The blob stays live for devices that keep syncing.
function isChat(type) {
    return type === ENTITY_TYPES.CHAT || type === ENTITY_TYPES.GROUP_CHAT;
}

function deviceChoice(entry, deviceId) {
    const choices = entry?.deleteNotice?.choices;
    return choices && Object.hasOwn(choices, deviceId) ? choices[deviceId] : null;
}

function ignored(choice) {
    return ['origin', 'private', 'follow'].includes(choice?.mode);
}

function noticeInfo(entry) {
    const notice = entry?.deleteNotice;
    return notice ? { id: notice.id, device: notice.device, at: notice.at } : undefined;
}

function describeChange(item, safeDelete) {
    const { key, type, action, localItem, remoteEntry, localHash, localContent } = item;
    const chat = type === ENTITY_TYPES.CHAT || type === ENTITY_TYPES.GROUP_CHAT;
    const remoteHash = remoteEntry && !remoteEntry.deleted ? remoteEntry.sha256 : null;
    const choices = [];
    if (action === 'notify') {
        choices.push('notify', 'remote');
    } else if (action === 'deletion-request') {
        choices.push('continue');
        if (localHash) choices.push('private');
        choices.push('follow');
    } else if (action !== 'missing-character') {
        if (localHash) choices.push('local');
        if (remoteHash) choices.push('remote');
        if (localHash && remoteHash) choices.push('both');
        if (!safeDelete && action.startsWith('delete-')) choices.push('delete');
    }
    return {
        key, type, action, label: safeLabel(item.meta), localHash, remoteHash, choices,
        copy: isCopy(item),
        notice: action === 'deletion-request' ? noticeInfo(remoteEntry) : undefined,
        local: localItem ? {
            mtime: localItem.mtime,
            size: localContent === null ? localItem.size : toUint8Array(localContent).byteLength,
            messages: chat ? (typeof localContent === 'string' ? countJsonlMessages(localContent)
                : item.baseRecord?.msgCount ?? localItem.msgCount) : undefined,
        } : null,
        remote: remoteHash ? {
            mtime: remoteEntry.mtime, device: remoteEntry.updatedBy, size: remoteEntry.rawSize,
            messages: chat ? remoteEntry.msgCount : undefined,
        } : null,
    };
}

function lastMessage(content) {
    if (!content) return '';
    for (const line of content.trim().split(/\r?\n/).reverse()) {
        try {
            const row = JSON.parse(line);
            if (typeof row.mes === 'string' && row.mes.trim()) return row.mes.trim().slice(-240);
        } catch { /* Ignore non-message rows. */ }
    }
    return '';
}

// A reviewed plan is an allowlist. Validate every choice before writing any item.
function reviewedQueue(actions, decisions, safeDelete) {
    const byKey = new Map(actions.map(item => [item.key, item]));
    return decisions.map(decision => {
        const item = byKey.get(decision.key);
        if (!item || item.action === 'noop') throw new Error('差异清单已变化，请重新比对。');
        byKey.delete(item.key);
        const change = describeChange(item, safeDelete);
        if (change.localHash !== decision.localHash || change.remoteHash !== decision.remoteHash
            || change.notice?.id !== decision.noticeId
            || change.action !== decision.action || !change.choices.includes(decision.choice)) {
            throw new Error(`记录已变化或选择无效，请重新比对：${change.label}`);
        }
        const action = { local: 'push', remote: 'pull', both: 'conflict' }[decision.choice] || item.action;
        return { ...item, action, choice: decision.choice };
    });
}

/**
 * Clone metadata with a new conflict copy name.
 * @param {import('./protocol.js').EntityType} type
 * @param {Record<string, any>} meta
 * @param {Date} [date]
 * @returns {Record<string, any>}
 */
function buildConflictMeta(type, meta, date = new Date()) {
    switch (type) {
        case ENTITY_TYPES.CHARACTER: {
            const avatar = makeConflictFileName(meta.avatar, date);
            return {
                ...meta,
                avatar,
                characterDir: avatarToCharacterDir(avatar),
                name: makeConflictName(meta.name || meta.characterDir || avatarToCharacterDir(meta.avatar), date),
            };
        }
        case ENTITY_TYPES.CHAT:
            return { ...meta, chatName: makeConflictName(meta.chatName, date) };
        case ENTITY_TYPES.GROUP_CHAT:
            return { ...meta, chatId: makeConflictName(meta.chatId, date) };
        case ENTITY_TYPES.GROUP:
            return { ...meta, groupId: makeConflictName(meta.groupId, date), name: makeConflictName(meta.name || meta.groupId, date) };
        case ENTITY_TYPES.WORLD:
            return { ...meta, name: makeConflictName(meta.name, date) };
        default:
            return { ...meta };
    }
}

export class SyncEngine {
    /**
     * @param {{
     *   webdav: import('./webdav.js').WebDavClient,
     *   localAdapter: {
     *     listItems: (opts?: { strict?: boolean, simple?: boolean, includeCharacters?: boolean, includeChats?: boolean, includeGroups?: boolean, includeWorlds?: boolean }) => Promise<LocalItemDescriptor[]>,
     *     readItem: (item: LocalItemDescriptor) => Promise<string | Uint8Array>,
     *     writeItem: (entry: { key: string, type: import('./protocol.js').EntityType, meta: Record<string, any> }, content: string | Uint8Array) => Promise<LocalItemDescriptor | void>,
     *     deleteItem?: (entry: { key: string, type: import('./protocol.js').EntityType, meta: Record<string, any> }) => Promise<void>,
     *     listAvailableCharacters?: () => Promise<Set<string> | string[]>,
     *   },
     *   stateStore: {
     *     getAll: () => Promise<Record<string, BaselineRecord>>,
     *     setMany: (records: Record<string, BaselineRecord>) => Promise<void>,
     *     removeMany?: (keys: string[]) => Promise<void>,
     *     appendLog?: (entry: any) => Promise<void>,
     *   },
     *   options?: {
     *     deviceId?: string,
     *     includeCharacters?: boolean,
     *     includeChats?: boolean,
     *     includeGroups?: boolean,
     *     includeWorlds?: boolean,
     *     safeDelete?: boolean,
     *     checkpointEvery?: number,
     *     lockTtlMs?: number,
     *     trafficState?: import('./traffic.js').TrafficState | null,
     *     onProgress?: ((evt: { phase: string, current: number, total: number, message: string, counts?: Record<string, number> }) => void) | null,
     *   }
     * }} params
     */
    constructor({ webdav, localAdapter, stateStore, options = {} }) {
        this.webdav = webdav;
        this.localAdapter = localAdapter;
        this.stateStore = stateStore;
        this.options = {
            deviceId: options.deviceId || 'device-unknown',
            includeCharacters: options.includeCharacters ?? false,
            includeChats: options.includeChats ?? true,
            includeGroups: options.includeGroups ?? true,
            includeWorlds: options.includeWorlds ?? true,
            safeDelete: options.safeDelete ?? true,
            checkpointEvery: Math.max(1, Number(options.checkpointEvery ?? 20)),
            lockTtlMs: Math.max(30_000, Number(options.lockTtlMs ?? 10 * 60 * 1000)),
            trafficState: options.trafficState || null,
            onProgress: options.onProgress || null,
        };
    }

    /**
     * Check whether an entity type is enabled by sync scope options.
     * @param {import('./protocol.js').EntityType} type
     * @returns {boolean}
     */
    _isTypeEnabled(type) {
        if (type === ENTITY_TYPES.CHARACTER) return this.options.includeCharacters;
        if (type === ENTITY_TYPES.CHAT) return this.options.includeChats;
        if (type === ENTITY_TYPES.GROUP || type === ENTITY_TYPES.GROUP_CHAT) return this.options.includeGroups;
        if (type === ENTITY_TYPES.WORLD) return this.options.includeWorlds;
        return false;
    }

    /**
     * @returns {Promise<import('./protocol.js').SyncManifest>}
     */
    async _fetchManifest(strict = false) {
        const bytes = await this.webdav.getBytes(MANIFEST_FILE);
        if (!bytes) {
            return createEmptyManifest(this.options.deviceId);
        }
        const json = await gunzipText(bytes);
        const parsed = JSON.parse(json);
        if (!parsed || !parsed.entries || Array.isArray(parsed.entries) || typeof parsed.entries !== 'object') {
            if (strict) throw new Error('云端清单异常，无法清理。');
            return createEmptyManifest(this.options.deviceId);
        }
        return parsed;
    }

    /**
     * @param {import('./protocol.js').SyncManifest & { traffic?: any }} manifest
     * @param {{ upDelta?: number, downDelta?: number }} [trafficDelta]
     * @returns {Promise<{ rawBytes: number, gzBytes: number }>}
     */
    async _saveManifest(manifest, trafficDelta = {}) {
        manifest.updatedAt = new Date().toISOString();
        manifest.updatedBy = this.options.deviceId;
        if (this.options.trafficState) {
            const merged = mergeTrafficStates(this.options.trafficState, manifest.traffic);
            manifest.traffic = addTrafficUsage(merged, {
                uploadedBytes: trafficDelta.upDelta || 0,
                downloadedBytes: trafficDelta.downDelta || 0,
            });
            this.options.trafficState = manifest.traffic;
        }
        const json = JSON.stringify(manifest);
        const rawBytes = toUint8Array(json).byteLength;
        const gz = await gzipText(json);
        await this.webdav.putBytes(MANIFEST_FILE, gz);
        return { rawBytes, gzBytes: gz.byteLength };
    }

    /**
     * Acquire soft lock on WebDAV.
     * @param {boolean} forceUnlock
     * @returns {Promise<void>}
     */
    async _acquireLock(forceUnlock) {
        if (!forceUnlock) {
            const bytes = await this.webdav.getBytes(LOCK_FILE);
            if (bytes) {
                try {
                    const info = JSON.parse(new TextDecoder().decode(bytes));
                    const ageMs = Date.now() - Number(info.timestamp || 0);
                    if (info.deviceId && info.deviceId !== this.options.deviceId && ageMs < this.options.lockTtlMs) {
                        throw new SyncLockError(
                            `另一台设备 (${info.deviceId}) 正在同步中，请稍后再试（或使用强制解锁）`,
                            info
                        );
                    }
                } catch (err) {
                    if (err instanceof SyncLockError) throw err;
                    // Malformed lock file — safe to overwrite.
                }
            }
        }
        const lockPayload = toUint8Array(JSON.stringify({
            deviceId: this.options.deviceId,
            timestamp: Date.now(),
            startedAt: new Date().toISOString(),
        }));
        await this.webdav.putBytes(LOCK_FILE, lockPayload);
    }

    /**
     * Release soft lock safely.
     * @returns {Promise<void>}
     */
    async _releaseLock() {
        await this.webdav.deleteFile(LOCK_FILE).catch(() => {});
    }

    // Store choices in the WebDAV manifest so browser, server and scheduler agree,
    // even after the local incremental cache is cleared or the transport changes.
    async ignoredChats(restore) {
        const deviceId = this.options.deviceId;
        if (restore !== undefined && (!Array.isArray(restore) || !restore.length)) throw new Error('未选择聊天');
        if (restore) await this._acquireLock(false);
        try {
            const manifest = await this._fetchManifest(true);
            const rows = [];
            for (const [key, entry] of Object.entries(manifest.entries)) {
                const choice = deviceChoice(entry, deviceId);
                if (!isChat(entry.type) || entry.deleted || !ignored(choice)) continue;
                rows.push({ key, label: safeLabel(entry.meta), mode: choice.mode, at: choice.at,
                    noticeId: entry.deleteNotice.id, messages: entry.msgCount });
            }
            if (!restore) return { deviceId, rows };
            const byKey = new Map(rows.map(row => [row.key, row]));
            for (const { key, noticeId, mode } of restore) {
                const row = byKey.get(key);
                if (!row || row.noticeId !== noticeId || row.mode !== mode) throw new Error('忽略记录已变化，请重新打开列表。');
                byKey.delete(key);
                const at = new Date().toISOString();
                manifest.entries[key].deleteNotice.choices[deviceId] = { mode: 'continue', at, resetId: noticeId + ':' + at };
            }
            // Missing files must download again, and divergent local-only files must
            // pass through normal conflict review instead of overwriting either side.
            await this.stateStore.removeMany(restore.map(row => row.key));
            await this._saveManifest(manifest);
            return { deviceId, restored: restore.length };
        } finally {
            if (restore) await this._releaseLock();
        }
    }

    async _readCleanupBlob(entry) {
        if (!/^blobs\/c_[A-Za-z0-9_]+\.jsonl\.gz$/.test(entry.blobPath)) throw new Error('聊天文件路径异常，已停止清理。');
        const bytes = await this.webdav.getBytes(entry.blobPath);
        if (!bytes) throw new Error('云端聊天文件缺失，请检查同步目录。');
        const text = await gunzipText(bytes);
        if (await sha256Hex(text) !== entry.sha256) throw new Error('云端聊天已变化，请重新扫描。');
        return text;
    }

    async _listCleanupChats() {
        return this.localAdapter.listItems({
            includeCharacters: false, includeChats: true, includeGroups: false, includeWorlds: false, strict: true, simple: true,
        });
    }

    async _verifyCleanupLocal(item, hash, text) {
        const saved = await this.localAdapter.readItem(item);
        const localHash = await sha256Hex(saved);
        if (localHash !== hash && serializeJsonl(parseJsonl(saved)) !== serializeJsonl(parseJsonl(text))) {
            throw new Error('保留项写入校验失败，已停止清理。');
        }
        return localHash;
    }

    async _assertCleanupTarget(keep, oldLocal) {
        const expected = keep.local ? keep : oldLocal;
        if (expected) {
            if (await sha256Hex(await this.localAdapter.readItem(expected.local)) !== expected.hash) {
                throw new Error('本地聊天已变化，请重新扫描。');
            }
        } else {
            // A formerly cloud-only keeper may have acquired a new local version.
            const folded = keep.key.normalize().toLowerCase();
            if ((await this._listCleanupChats()).some(item => item.key.normalize().toLowerCase() === folded)) {
                throw new Error('本地已有同名聊天，请重新扫描。');
            }
        }
    }

    async _duplicateGroups(manifest, keys) {
        const items = await this._listCleanupChats();
        const byCharacter = new Map();
        const add = (key, entry, side) => {
            if (entry.type !== ENTITY_TYPES.CHAT || (keys && !keys.has(key))) return;
            const cloud = manifest.entries[key];
            if (cloud?.deleteNotice && deviceChoice(cloud, this.options.deviceId)?.mode !== 'continue') return;
            const { characterDir, chatName } = entry.meta;
            if (![characterDir, chatName].every(s => typeof s === 'string' && s && !/[\\/\0]/.test(s) && s !== '.' && s !== '..')
                || makeLogicalKey(ENTITY_TYPES.CHAT, entry.meta) !== key || key !== entry.key) {
                throw new Error('聊天文件名异常，已停止清理。');
            }
            if (!byCharacter.has(characterDir)) byCharacter.set(characterDir, new Map());
            const group = byCharacter.get(characterDir);
            if (!group.has(key)) group.set(key, { key });
            group.get(key)[side] = entry;
        };
        for (const item of items) add(item.key, item, 'local');
        for (const [key, entry] of Object.entries(manifest.entries)) {
            if (!entry.deleted) add(key, entry, 'remote');
        }
        const result = [];
        for (const files of byCharacter.values()) {
            const versions = [];
            for (const { key, local, remote } of files.values()) {
                if (files.size === 1 && !(local && remote)) continue;
                const text = local ? await this.localAdapter.readItem(local) : null;
                const hash = local ? await sha256Hex(text) : null;
                const cloud = remote && (hash !== remote.sha256 || keys) ? await this._readCleanupBlob(remote) : null;
                // Browser APIs may normalize JSONL formatting when saving a downloaded chat.
                const same = local && remote && (hash === remote.sha256
                    || serializeJsonl(parseJsonl(text)) === serializeJsonl(parseJsonl(cloud)));
                if (local) versions.push({ key, meta: local.meta, hash, text, local, remote: same ? remote : null });
                if (remote && !same) versions.push({ key, meta: remote.meta, hash: remote.sha256, text: cloud, remote });
            }
            for (const group of duplicateChatGroups(versions)) {
                // A filename can have different local and remote content. Bind both to the confirmation.
                const snapshot = group.map(v => JSON.stringify([v.key, v.hash, !!v.local, v.remote?.sha256])).sort();
                const id = await sha256Hex(JSON.stringify(snapshot));
                result.push({ id, group });
            }
        }
        return result;
    }

    /** Read-only when no choices are supplied. Never trust client paths or deletion lists. */
    async cleanupChats(choices) {
        const apply = choices !== undefined;
        if (apply && (!Array.isArray(choices) || !choices.length || !this.localAdapter.deleteItem
            || choices.some(c => !Array.isArray(c?.keys) || !c.keys.includes(c.keepKey) || !c.keepHash))) {
            throw new Error('请先选择要保留的聊天。');
        }
        const startUp = this.webdav.bytesUploaded || 0;
        const startDown = this.webdav.bytesDownloaded || 0;
        if (apply) await this._acquireLock(false);
        try {
            const manifest = await this._fetchManifest(true);
            const priorEntries = apply ? await sha256Hex(JSON.stringify(manifest.entries)) : null;
            const keys = apply ? new Set(choices.flatMap(c => c.keys)) : null;
            const groups = await this._duplicateGroups(manifest, keys);
            const traffic = () => this.options.trafficState ? addTrafficUsage(
                mergeTrafficStates(this.options.trafficState, manifest.traffic),
                { uploadedBytes: this.webdav.bytesUploaded - startUp, downloadedBytes: this.webdav.bytesDownloaded - startDown }
            ) : null;
            if (!apply) return {
                traffic: traffic(),
                groups: groups.map(({ id, group }) => ({
                    id, character: group[0].meta.characterDir,
                    versions: group.map(v => ({
                        key: v.key, hash: v.hash, name: v.meta.chatName, messages: v.messages,
                        excerpt: v.excerpt, local: !!v.local, remote: !!v.remote,
                        mtime: v.local?.mtime || v.remote?.mtime, device: v.remote?.updatedBy,
                    })),
                })),
            };

            const remaining = new Map(groups.map(g => [g.id, g.group]));
            const plans = choices.map(c => {
                const group = remaining.get(c.id);
                remaining.delete(c.id);
                const keep = group?.find(v => v.key === c.keepKey && v.hash === c.keepHash);
                if (!keep) throw new Error('聊天内容或位置已变化，请重新扫描。');
                const names = new Map();
                for (const v of group) {
                    const folded = v.key.normalize().toLowerCase();
                    if (names.has(folded) && names.get(folded) !== v.key) throw new Error('存在可能指向同一文件的名称，请手动检查。');
                    names.set(folded, v.key);
                }
                return { group, keep };
            });
            const now = new Date().toISOString();
            const device = this.options.deviceId;
            const removeBlobs = new Set();
            const removeLocal = [];
            const removedKeys = new Set();
            const updatedLocalKeys = [];
            const baselines = {};
            const type = ENTITY_TYPES.CHAT;
            const pendingKeepers = [];
            // Stage remote keepers and the manifest without changing any local chat.
            // Old blobs remain readable until the new manifest commits.
            for (const { group, keep } of plans) {
                const { key, meta, text, hash } = keep;
                const other = group.filter(v => v !== keep);
                const oldLocal = other.find(v => v.key === key && v.local);
                const discarded = other.filter(v => v.key === key).map(v => v.hash);
                let entry = keep.remote;
                if (!entry) {
                    const blobPath = makeBlobPath(type, meta, await sha256Hex(key + ':' + hash));
                    const gz = await gzipText(text);
                    await this.webdav.putBytes(blobPath, gz);
                    entry = { key, type, meta, blobPath, sha256: hash, rawSize: toUint8Array(text).length,
                        gzSize: gz.length, mtime: keep.local.mtime || Date.now(), msgCount: keep.messages,
                        updatedAt: now, updatedBy: device, deleted: false };
                    await this._readCleanupBlob(entry);
                }
                await this._assertCleanupTarget(keep, oldLocal);
                pendingKeepers.push({ keep, oldLocal, entry });
                manifest.entries[key] = { ...entry, deleteNotice: manifest.entries[key]?.deleteNotice, cleanupRejected: [...(entry.cleanupRejected || []), ...discarded] };
                for (const v of other) {
                    if (v.remote) removeBlobs.add(v.remote.blobPath);
                    if (v.key === key) continue;
                    if (v.local) removeLocal.push(v);
                    removedKeys.add(v.key);
                    const prev = manifest.entries[v.key];
                    manifest.entries[v.key] = { ...prev, key: v.key, type, meta: v.meta, deleted: true,
                        cleanup: true, sha256: v.hash, updatedAt: now, updatedBy: device,
                        cleanupRejected: [...(prev?.cleanupRejected || []), v.hash] };
                }
            }
            const current = await this._fetchManifest(true);
            if (await sha256Hex(JSON.stringify(current.entries)) !== priorEntries) {
                throw new Error('清理期间云端清单已变化，未删除文件，请重新扫描。');
            }
            const usage = traffic();
            if (usage) this.options.trafficState = usage;
            try {
                await this._saveManifest(manifest);
                const committed = await this._fetchManifest(true);
                if (JSON.stringify(committed.entries) !== JSON.stringify(manifest.entries)) {
                    throw new Error('云端清单写入校验失败');
                }
            } catch (err) {
                // The server may have committed despite a lost PUT/GET response.
                throw new Error(`云端清单提交状态未确认，未改动本地聊天或删除文件，请重新扫描：${err.message}`, { cause: err });
            }
            const errors = [];
            const recovery = [];
            try {
                // Validate every keeper again after the network commit, before touching any local chat.
                for (const { keep, oldLocal } of pendingKeepers) {
                    await this._assertCleanupTarget(keep, oldLocal);
                }
                for (const { keep, oldLocal, entry } of pendingKeepers) {
                    const { key, meta, text, hash } = keep;
                    let local = keep.local;
                    if (!local) {
                        if (oldLocal) {
                            // A save can succeed locally and then fail/lose its response. Persist and
                            // verify a separate, readable chat before any same-name overwrite.
                            // Keep the copy on interruption, even across a restart.
                            const occupied = new Set([
                                ...Object.keys(manifest.entries),
                                ...(await this._listCleanupChats()).map(item => item.key),
                            ].map(k => k.normalize().toLowerCase()));
                            let backup;
                            do {
                                const suffix = (await sha256Hex(key + ':' + Date.now() + ':' + Math.random())).slice(0, 16);
                                const backupMeta = { ...oldLocal.meta, chatName: 'cleanup-recovery-' + suffix };
                                backup = { key: makeLogicalKey(type, backupMeta), type, meta: backupMeta };
                            } while (occupied.has(backup.key.normalize().toLowerCase()));
                            const record = { item: backup, hash: null, original: safeLabel(meta) };
                            recovery.push(record);
                            const written = await this.localAdapter.writeItem(backup, oldLocal.text);
                            record.item = written || backup;
                            record.hash = await this._verifyCleanupLocal(record.item, oldLocal.hash, oldLocal.text);
                        }
                        // Check the target immediately before replacement, including changes while
                        // writing the recovery copy or a new file under a formerly absent name.
                        await this._assertCleanupTarget(keep, oldLocal);
                        local = await this.localAdapter.writeItem({ key, type, meta }, text);
                        updatedLocalKeys.push(key);
                    } else {
                        await this._assertCleanupTarget(keep, oldLocal);
                    }
                    const localHash = await this._verifyCleanupLocal(local || { key, type, meta }, hash, text);
                    baselines[key] = { key, type, baseHash: entry.sha256, localHash, quickSig: local?.quickSig || '',
                        blobPath: entry.blobPath, msgCount: keep.messages, mtime: local?.mtime || Date.now(), lastSyncAt: now };
                }
                // Do not delete any originals or retired blobs until all local keepers verify.
                const live = new Set(Object.values(manifest.entries).filter(e => !e.deleted).map(e => e.blobPath));
                for (const blob of removeBlobs) {
                    if (live.has(blob)) continue;
                    try { await this.webdav.deleteFile(blob); }
                    catch (err) { errors.push({ message: `云端文件清理失败：${blob} · ${err.message}` }); }
                }
                for (const v of removeLocal) {
                    try {
                        if (await sha256Hex(await this.localAdapter.readItem(v.local)) !== v.hash) throw new Error('内容已变化，已保留');
                        await this.localAdapter.deleteItem(v.local);
                        updatedLocalKeys.push(v.key);
                    } catch (err) { errors.push({ message: `${v.meta.chatName} · ${err.message}` }); }
                }
                await this.stateStore.setMany(baselines);
                await this.stateStore.removeMany?.([...removedKeys]);
            } catch (err) {
                const copies = recovery.map(({ item, original, hash }) =>
                    `${original} → ${safeLabel(item.meta)}${hash ? '' : '（待核验）'}`);
                throw new Error(`云端清单已提交，本地清理中止：${err.message}`
                    + (copies.length ? `。请检查本地恢复副本：${copies.join('；')}` : '。请重新扫描。'), { cause: err });
            }

            // Only discard recovery copies after the whole operation succeeds.
            for (const { item, hash, original } of recovery) {
                try {
                    if (errors.length || await sha256Hex(await this.localAdapter.readItem(item)) !== hash) {
                        throw new Error('清理未完全成功或副本已变化');
                    }
                    await this.localAdapter.deleteItem(item);
                } catch (err) {
                    errors.push({ message: `请检查恢复副本 ${safeLabel(item.meta)}（${original}）：${err.message}` });
                }
            }
            const replaced = plans.reduce((sum, p) => sum + p.group.length - 1, 0);
            const summary = errors.length
                ? `已保留 ${plans.length} 份，清理有 ${errors.length} 项异常，请检查详情。`
                : `清理完成：保留 ${plans.length} 份，删除或覆盖 ${replaced} 个重复版本。`;
            const report = { finishedAt: new Date().toISOString(), updatedLocalKeys, errors, traffic: usage, summary };
            try { await this.stateStore.appendLog?.(report); }
            catch (err) {
                errors.push({ message: `清理记录保存失败：${err.message}` });
                report.summary = `聊天清理已执行，但有 ${errors.length} 项异常，请检查详情。`;
            }
            return report;
        } finally {
            if (apply) await this._releaseLock();
        }
    }

    /**
     * Compute a dry-run sync plan (also used as step 1 of sync()).
     * @param {{ filterKeys?: Set<string> | string[] | null, manifest?: import('./protocol.js').SyncManifest }} [opts]
     * @returns {Promise<{
     *   manifest: import('./protocol.js').SyncManifest,
     *   actions: SyncAction[],
     *   missingCharacters: string[],
     *   counts: Record<string, number>,
     * }>}
     */
    async buildPlan(opts = {}) {
        const filterSet = opts.filterKeys ? new Set(opts.filterKeys) : null;
        this.options.onProgress?.({ phase: 'scan', current: 0, total: 0, message: '正在读取远端索引与本地清单...' });

        const manifest = opts.manifest || await this._fetchManifest();
        const baselines = await this.stateStore.getAll();
        const localItems = await this.localAdapter.listItems({
            strict: true,
            includeCharacters: this.options.includeCharacters,
            includeChats: this.options.includeChats,
            includeGroups: this.options.includeGroups,
            includeWorlds: this.options.includeWorlds,
        });

        /** @type {Set<string> | null} */
        let availableChars = null;
        if (this.options.includeChats && typeof this.localAdapter.listAvailableCharacters === 'function') {
            const list = await this.localAdapter.listAvailableCharacters();
            availableChars = list instanceof Set ? list : new Set(list);
        }

        // Single-pass unlock: if character card sync is enabled, characters being pulled
        // in this same run satisfy solo chat dependencies immediately.
        if (this.options.includeCharacters && availableChars) {
            for (const item of localItems) {
                if (item.type === ENTITY_TYPES.CHARACTER && item.meta?.characterDir) {
                    availableChars.add(item.meta.characterDir);
                }
            }
            for (const entry of Object.values(manifest.entries)) {
                if (entry.type === ENTITY_TYPES.CHARACTER && !entry.deleted && entry.meta?.characterDir) {
                    availableChars.add(entry.meta.characterDir);
                }
            }
        }

        /** @type {Map<string, LocalItemDescriptor>} */
        const localMap = new Map();
        for (const item of localItems) {
            if (!this._isTypeEnabled(item.type)) continue;
            if (filterSet && !filterSet.has(item.key)) continue;
            localMap.set(item.key, item);
        }

        /** @type {Set<string>} */
        const allKeys = new Set(localMap.keys());
        for (const [key, entry] of Object.entries(manifest.entries)) {
            if (!this._isTypeEnabled(entry.type)) continue;
            if (filterSet && !filterSet.has(key)) continue;
            allKeys.add(key);
        }
        for (const [key, base] of Object.entries(baselines)) {
            if (!this._isTypeEnabled(base.type)) continue;
            if (filterSet && !filterSet.has(key)) continue;
            allKeys.add(key);
        }

        /** @type {SyncAction[]} */
        const actions = [];
        /** @type {Set<string>} */
        const missingCharacters = new Set();

        const keyList = Array.from(allKeys).sort();
        for (let i = 0; i < keyList.length; i++) {
            const key = keyList[i];
            const localItem = localMap.get(key) || null;
            const remoteEntry = manifest.entries[key] || null;
            let baseRecord = baselines[key] || null;
            const type = localItem?.type || remoteEntry?.type || baseRecord?.type;
            if (!type) continue;
            const meta = localItem?.meta || remoteEntry?.meta || {};
            const response = deviceChoice(remoteEntry, this.options.deviceId);
            if (isChat(type) && ignored(response)) continue;
            // An unignore can originate in a different transport with its own baseline store.
            if (response?.resetId && baseRecord?.resetId !== response.resetId) baseRecord = null;

            /** @type {string | null} */
            let localHash = null;
            /** @type {string | Uint8Array | null} */
            let localContent = null;

            if (localItem) {
                if (baseRecord && baseRecord.quickSig && baseRecord.quickSig === localItem.quickSig && baseRecord.localHash) {
                    localHash = baseRecord.localHash;
                } else {
                    localContent = await this.localAdapter.readItem(localItem);
                    localHash = await sha256Hex(localContent);
                }
            }

            const baseHash = baseRecord?.baseHash || null;
            const remoteHash = remoteEntry && !remoteEntry.deleted ? remoteEntry.sha256 : null;
            const remoteDeleted = Boolean(remoteEntry?.deleted);

            /** @type {SyncAction['action']} */
            let action = 'noop';

            if (isChat(type) && remoteHash && remoteEntry.deleteNotice && !response) {
                action = 'deletion-request';
            } else if (isChat(type) && !localHash && remoteHash && baseHash) {
                // The remote may have advanced after the local deletion. Never silently pull it back.
                if (type === ENTITY_TYPES.CHAT && availableChars && !availableChars.has(meta.characterDir)) {
                    action = 'missing-character';
                    missingCharacters.add(meta.characterDir);
                } else {
                    action = 'notify';
                }
            } else if (localHash && remoteEntry?.cleanup && remoteDeleted) {
                // A stale device must not recreate a retired chat even without a baseline.
                action = remoteEntry.cleanupRejected?.includes(localHash) ? 'noop' : 'conflict';
            } else if (localHash && remoteHash && remoteHash !== localHash && remoteEntry.cleanupRejected?.includes(localHash)) {
                action = 'conflict';
            } else if (localHash && remoteHash && (localHash === remoteHash
                || (baseHash === remoteHash && baseRecord?.localHash === localHash))) {
                action = 'noop';
            } else if (localHash && !remoteHash) {
                if (remoteDeleted && baseHash && localHash === baseHash) {
                    action = 'delete-local';
                } else if (remoteDeleted && baseHash && localHash !== baseHash) {
                    action = 'conflict';
                } else {
                    action = 'push';
                }
            } else if (!localHash && remoteHash) {
                if (baseHash && remoteHash === baseHash) {
                    action = 'delete-remote';
                } else if (
                    type === ENTITY_TYPES.CHAT
                    && availableChars
                    && meta.characterDir
                    && !availableChars.has(meta.characterDir)
                ) {
                    action = 'missing-character';
                    missingCharacters.add(meta.characterDir);
                } else {
                    action = 'pull';
                }
            } else if (localHash && remoteHash && localHash !== remoteHash) {
                if (!baseHash) {
                    // No common baseline: wait for a user decision.
                    action = 'conflict';
                } else if (localHash === baseHash) {
                    action = 'pull';
                } else if (remoteHash === baseHash) {
                    action = 'push';
                } else {
                    action = 'conflict';
                }
            }

            actions.push({
                action,
                key,
                type,
                meta,
                localItem,
                remoteEntry,
                baseRecord,
                localHash,
                localContent,
            });
        }

        return {
            manifest,
            actions,
            missingCharacters: Array.from(missingCharacters).sort(),
            counts: countActions(actions),
        };
    }

    /**
     * Execute full or incremental sync (or dry-run preview).
     * @param {{ dryRun?: boolean, forceUnlock?: boolean, filterKeys?: Set<string> | string[] | null, pullOnly?: boolean, decisions?: any[], inspect?: boolean }} [opts]
     */
    async sync(opts = {}) {
        const dryRun = Boolean(opts.dryRun);
        const pullOnly = Boolean(opts.pullOnly);
        const startedAt = new Date().toISOString();
        const startMs = Date.now();
        const startReqCount = this.webdav.requestCount;
        const startUpBytes = this.webdav.bytesUploaded || 0;
        const startDownBytes = this.webdav.bytesDownloaded || 0;
        let lastAccountedUpBytes = startUpBytes;
        let lastAccountedDownBytes = startDownBytes;

        if (dryRun) {
            const plan = await this.buildPlan({ filterKeys: opts.filterKeys });
            const changes = plan.actions.filter(a => a.action !== 'noop');
            const actions = changes.map(item => describeChange(item, this.options.safeDelete));
            // Read message text only on explicit request, never in the normal list or sync log.
            if (opts.inspect && changes.length === 1 && [ENTITY_TYPES.CHAT, ENTITY_TYPES.GROUP_CHAT].includes(changes[0].type)) {
                const item = changes[0];
                const row = actions[0];
                if (row.local) {
                    const text = item.localContent ?? await this.localAdapter.readItem(item.localItem);
                    if (await sha256Hex(text) !== row.localHash) throw new Error('本地聊天已变化，请重新比对。');
                    row.local.excerpt = lastMessage(text);
                }
                if (row.remote) {
                    const bytes = await this.webdav.getBytes(item.remoteEntry.blobPath);
                    if (!bytes) throw new Error('远端聊天不存在，请重新比对。');
                    const text = await gunzipText(bytes);
                    if (await sha256Hex(text) !== row.remoteHash) throw new Error('远端聊天已变化，请重新比对。');
                    row.remote.excerpt = lastMessage(text);
                }
            }
            return {
                dryRun: true,
                partial: false,
                rateLimited: false,
                startedAt,
                finishedAt: new Date().toISOString(),
                durationMs: Date.now() - startMs,
                requestsMade: this.webdav.requestCount - startReqCount,
                counts: plan.counts,
                missingCharacters: plan.missingCharacters,
                uploadedCount: 0,
                downloadedCount: 0,
                conflictCount: 0,
                uploadedRawBytes: 0,
                uploadedGzBytes: 0,
                downloadedRawBytes: 0,
                downloadedGzBytes: 0,
                trafficUploadedBytes: Math.max(0, (this.webdav.bytesUploaded || 0) - startUpBytes),
                trafficDownloadedBytes: Math.max(0, (this.webdav.bytesDownloaded || 0) - startDownBytes),
                remoteTraffic: /** @type {any} */ (plan.manifest).traffic || null,
                traffic: this.options.trafficState
                    ? addTrafficUsage(
                        mergeTrafficStates(this.options.trafficState, /** @type {any} */ (plan.manifest).traffic),
                        {
                            uploadedBytes: Math.max(0, (this.webdav.bytesUploaded || 0) - startUpBytes),
                            downloadedBytes: Math.max(0, (this.webdav.bytesDownloaded || 0) - startDownBytes),
                        }
                    )
                    : null,
                updatedLocalKeys: [],
                conflictCopies: [],
                remoteDeletedSkipped: [],
                remainingCount: 0,
                errors: [],
                actions,
            };
        }

        if (opts.decisions !== undefined && (!Array.isArray(opts.decisions) || pullOnly)) {
            throw new Error('无效的差异清单。');
        }
        await this._acquireLock(Boolean(opts.forceUnlock));

        const report = {
            dryRun: false,
            pendingReview: 0,
            noticesSent: 0,
            noticesHandled: 0,
            partial: false,
            rateLimited: false,
            startedAt,
            finishedAt: startedAt,
            durationMs: 0,
            requestsMade: 0,
            counts: { push: 0, pull: 0, conflict: 0, deleteRemote: 0, deleteLocal: 0, missingCharacter: 0, noop: 0 },
            missingCharacters: /** @type {string[]} */ ([]),
            uploadedCount: 0,
            downloadedCount: 0,
            conflictCount: 0,
            uploadedRawBytes: 0,
            uploadedGzBytes: 0,
            downloadedRawBytes: 0,
            downloadedGzBytes: 0,
            trafficUploadedBytes: 0,
            trafficDownloadedBytes: 0,
            remoteTraffic: /** @type {any} */ (null),
            traffic: /** @type {any} */ (null),
            updatedLocalKeys: /** @type {string[]} */ ([]),
            conflictCopies: /** @type {Array<{ original: string, copy: string }>} */ ([]),
            remoteDeletedSkipped: /** @type {string[]} */ ([]),
            remainingCount: 0,
            errors: /** @type {Array<{ key: string, message: string }>} */ ([]),
        };

        let manifestDirty = false;
        /** @type {Record<string, BaselineRecord>} */
        const pendingBaselines = {};
        /** @type {string[]} */
        const pendingRemovedBaselines = [];
        const followDeletes = [];
        let opsSinceCheckpoint = 0;

        try {
            const plan = await this.buildPlan({ filterKeys: opts.filterKeys });
            const { manifest } = plan;
            const selected = opts.decisions && reviewedQueue(plan.actions, opts.decisions, this.options.safeDelete);
            report.counts = plan.counts;
            report.missingCharacters = plan.missingCharacters;
            report.remoteTraffic = /** @type {any} */ (manifest).traffic || null;

            // Backfill baselines for noop items whose quickSig changed (e.g. identical content rewritten).
            for (const item of plan.actions) {
                if (item.action === 'noop' && item.localItem && item.remoteEntry && !item.remoteEntry.deleted) {
                    const needsBaselineUpdate = !item.baseRecord
                        || item.baseRecord.baseHash !== item.remoteEntry.sha256
                        || item.baseRecord.quickSig !== item.localItem.quickSig;
                    if (needsBaselineUpdate) {
                        pendingBaselines[item.key] = {
                            key: item.key,
                            type: item.type,
                            baseHash: item.remoteEntry.sha256,
                            localHash: item.localHash || item.remoteEntry.sha256,
                            quickSig: item.localItem.quickSig,
                            blobPath: item.remoteEntry.blobPath,
                            mtime: item.localItem.mtime || Date.now(),
                            msgCount: item.remoteEntry.msgCount || 0,
                            lastSyncAt: new Date().toISOString(),
                        };
                    }
                }
            }

            const workQueue = selected ?? plan.actions.filter((a) => {
                if (a.action === 'noop' || a.action === 'missing-character') return false;
                if (a.action === 'conflict' || a.action === 'deletion-request'
                    || (pullOnly && a.action === 'notify') || isCopy(a)) {
                    report.pendingReview++;
                    return false;
                }
                if (pullOnly && (a.action === 'push' || a.action === 'delete-remote')) return false;
                return true;
            });

            // Sort characters first, then worlds, groups, group_chats, and solo chats.
            workQueue.sort((a, b) => {
                const rank = (t) => (
                    t === ENTITY_TYPES.CHARACTER ? -1
                        : t === ENTITY_TYPES.WORLD ? 0
                            : t === ENTITY_TYPES.GROUP ? 1
                                : t === ENTITY_TYPES.GROUP_CHAT ? 2
                                    : 3
                );
                return rank(a.type) - rank(b.type);
            });

            this.options.onProgress?.({
                phase: 'planned',
                current: 0,
                total: workQueue.length,
                counts: countActions(workQueue),
                message: workQueue.length > 0 ? `预计同步 ${workQueue.length} 个文件` : '已是最新，无需同步',
            });

            const flushCheckpoint = async () => {
                if (manifestDirty) {
                    const curUp = this.webdav.bytesUploaded || 0;
                    const curDown = this.webdav.bytesDownloaded || 0;
                    const mBytes = await this._saveManifest(manifest, {
                        upDelta: Math.max(0, curUp - lastAccountedUpBytes),
                        downDelta: Math.max(0, curDown - lastAccountedDownBytes),
                    });
                    // Keep pointer at pre-manifest bytes so the manifest PUT itself
                    // is included in final traffic accounting (no under-count).
                    lastAccountedUpBytes = curUp;
                    lastAccountedDownBytes = curDown;
                    report.uploadedRawBytes += mBytes.rawBytes;
                    report.uploadedGzBytes += mBytes.gzBytes;
                    report.remoteTraffic = /** @type {any} */ (manifest).traffic || report.remoteTraffic;
                    manifestDirty = false;
                }
                // Do not erase a chat until WebDAV accepted this device's explicit answer.
                for (const item of followDeletes.splice(0)) {
                    try {
                        if (await sha256Hex(await this.localAdapter.readItem(item.localItem)) !== item.localHash) {
                            throw new Error('聊天已变化，已保留文件');
                        }
                        await this.localAdapter.deleteItem(item.localItem);
                        report.updatedLocalKeys.push(item.key);
                    } catch (err) {
                        report.errors.push({ key: item.key, message: `本机已忽略但未删除：${err.message}` });
                    }
                }
                if (Object.keys(pendingBaselines).length > 0) {
                    for (const [key, baseline] of Object.entries(pendingBaselines)) {
                        const resetId = deviceChoice(manifest.entries[key], this.options.deviceId)?.resetId;
                        if (resetId) baseline.resetId = resetId;
                    }
                    await this.stateStore.setMany({ ...pendingBaselines });
                    for (const k of Object.keys(pendingBaselines)) delete pendingBaselines[k];
                }
                if (pendingRemovedBaselines.length > 0 && typeof this.stateStore.removeMany === 'function') {
                    await this.stateStore.removeMany([...pendingRemovedBaselines]);
                    pendingRemovedBaselines.length = 0;
                }
                opsSinceCheckpoint = 0;
            };

            const pushLocalContent = async (actionItem, content, hashHex, overrideMeta = null) => {
                const meta = overrideMeta || actionItem.meta;
                const key = overrideMeta ? makeLogicalKey(actionItem.type, meta) : actionItem.key;
                const keyHash = await sha256Hex(key);
                const existingEntry = manifest.entries[key];
                const blobPath = existingEntry?.blobPath || makeBlobPath(actionItem.type, meta, keyHash);
                const isBinary = isBinaryEntityType(actionItem.type);
                const rawPayload = isBinary ? toUint8Array(/** @type {any} */ (content)) : null;
                const rawBytes = isBinary ? rawPayload.byteLength : toUint8Array(/** @type {string} */ (content)).byteLength;
                const uploadBytes = isBinary ? rawPayload : await gzipText(/** @type {string} */ (content));
                await this.webdav.putBytes(blobPath, uploadBytes);

                const msgCount = (actionItem.type === ENTITY_TYPES.CHAT || actionItem.type === ENTITY_TYPES.GROUP_CHAT)
                    ? countJsonlMessages(/** @type {string} */ (content))
                    : 0;
                const nowIso = new Date().toISOString();
                const mtime = actionItem.localItem?.mtime || Date.now();

                manifest.entries[key] = {
                    key,
                    type: actionItem.type,
                    meta,
                    blobPath,
                    sha256: hashHex,
                    rawSize: rawBytes,
                    gzSize: uploadBytes.byteLength,
                    mtime,
                    msgCount,
                    updatedAt: nowIso,
                    updatedBy: this.options.deviceId,
                    deleted: false,
                    cleanupRejected: existingEntry?.cleanupRejected,
                    deleteNotice: existingEntry?.deleteNotice,
                };
                manifestDirty = true;
                report.uploadedCount++;
                report.uploadedRawBytes += rawBytes;
                report.uploadedGzBytes += uploadBytes.byteLength;

                pendingBaselines[key] = {
                    key,
                    type: actionItem.type,
                    baseHash: hashHex,
                    localHash: hashHex,
                    quickSig: overrideMeta ? '' : (actionItem.localItem?.quickSig || ''),
                    blobPath,
                    mtime,
                    msgCount,
                    lastSyncAt: nowIso,
                };
            };

            const downloadRemoteContent = async (remoteEntry) => {
                const raw = await this.webdav.getBytes(remoteEntry.blobPath);
                if (!raw) {
                    throw new Error(`Remote blob missing: ${remoteEntry.blobPath}`);
                }
                if (isBinaryEntityType(remoteEntry.type)) {
                    report.downloadedCount++;
                    report.downloadedRawBytes += raw.byteLength;
                    report.downloadedGzBytes += raw.byteLength;
                    return raw;
                }
                const text = await gunzipText(raw);
                const rawBytes = toUint8Array(text).byteLength;
                report.downloadedCount++;
                report.downloadedRawBytes += rawBytes;
                report.downloadedGzBytes += raw.byteLength;
                return text;
            };

            for (let i = 0; i < workQueue.length; i++) {
                const item = workQueue[i];
                const label = safeLabel(item.meta);
                this.options.onProgress?.({
                    phase: 'sync',
                    current: i + 1,
                    total: workQueue.length,
                    message: `[${item.action}] ${label}`,
                });

                let currentCompleted = false;
                try {
                    if (item.action === 'notify') {
                        const at = new Date().toISOString();
                        const device = this.options.deviceId;
                        const previous = item.remoteEntry.deleteNotice;
                        const choices = Object.fromEntries(Object.entries(previous?.choices || {}).filter(([, c]) => ignored(c)));
                        const id = await sha256Hex(JSON.stringify([device, at, item.key, previous?.id]));
                        item.remoteEntry.deleteNotice = { id, device, at, choices: { ...choices, [device]: { mode: 'origin', at } } };
                        manifestDirty = true;
                        report.noticesSent++;
                        opsSinceCheckpoint++;
                    } else if (item.action === 'deletion-request') {
                        const notice = item.remoteEntry.deleteNotice;
                        const mode = item.choice;
                        if (mode === 'follow' && item.localItem) {
                            if (!this.localAdapter.deleteItem) throw new Error('本机不支持删除聊天。');
                            if (await sha256Hex(await this.localAdapter.readItem(item.localItem)) !== item.localHash) {
                                throw new Error('聊天已变化，已取消删除，请重新比对。');
                            }
                            followDeletes.push(item);
                        }
                        if (mode === 'follow' || (mode === 'continue' && !item.localItem)) pendingRemovedBaselines.push(item.key);
                        if (mode === 'continue' && item.localHash === item.remoteEntry.sha256) {
                            pendingBaselines[item.key] = {
                                key: item.key, type: item.type, baseHash: item.localHash, localHash: item.localHash,
                                quickSig: item.localItem.quickSig, blobPath: item.remoteEntry.blobPath,
                                mtime: item.localItem.mtime || Date.now(), msgCount: item.remoteEntry.msgCount || 0,
                                lastSyncAt: new Date().toISOString(),
                            };
                        }
                        notice.choices = { ...notice.choices, [this.options.deviceId]: { mode, at: new Date().toISOString() } };
                        manifestDirty = true;
                        report.noticesHandled++;
                        opsSinceCheckpoint++;
                    } else if (item.action === 'push') {
                        const content = item.localContent !== null
                            ? item.localContent
                            : await this.localAdapter.readItem(/** @type {LocalItemDescriptor} */ (item.localItem));
                        const hashHex = item.localContent === null ? await sha256Hex(content) : item.localHash;
                        if (hashHex !== item.localHash) throw new Error('本地内容已变化，请重新比对。');
                        await pushLocalContent(item, content, hashHex);
                        opsSinceCheckpoint++;
                    } else if (item.action === 'pull') {
                        const remoteEntry = /** @type {import('./protocol.js').ManifestEntry} */ (item.remoteEntry);
                        const content = await downloadRemoteContent(remoteEntry);
                        if (await sha256Hex(content) !== remoteEntry.sha256) throw new Error('远端文件与清单不一致，已停止覆盖。');
                        if (item.localItem && await sha256Hex(await this.localAdapter.readItem(item.localItem)) !== item.localHash) {
                            throw new Error('本地内容已变化，已停止覆盖，请重新比对。');
                        }
                        const written = await this.localAdapter.writeItem({
                            key: item.key,
                            type: item.type,
                            meta: remoteEntry.meta,
                        }, content);
                        report.updatedLocalKeys.push(item.key);
                        pendingBaselines[item.key] = {
                            key: item.key,
                            type: item.type,
                            baseHash: remoteEntry.sha256,
                            localHash: remoteEntry.sha256,
                            quickSig: written?.quickSig || '',
                            blobPath: remoteEntry.blobPath,
                            mtime: written?.mtime || Date.now(),
                            msgCount: remoteEntry.msgCount || 0,
                            lastSyncAt: new Date().toISOString(),
                        };
                        opsSinceCheckpoint++;
                    } else if (item.action === 'conflict') {
                        report.conflictCount++;
                        const localContent = item.localContent !== null
                            ? item.localContent
                            : await this.localAdapter.readItem(/** @type {LocalItemDescriptor} */ (item.localItem));
                        const localHash = item.localContent === null ? await sha256Hex(localContent) : item.localHash;
                        if (localHash !== item.localHash) throw new Error('本地内容已变化，请重新比对。');

                        if (item.remoteEntry && !item.remoteEntry.deleted) {
                            const remoteContent = await downloadRemoteContent(item.remoteEntry);
                            const remoteHash = await sha256Hex(remoteContent);
                            if (remoteHash !== item.remoteEntry.sha256) throw new Error('远端文件与清单不一致，请重新比对。');
                            const conflictMeta = buildConflictMeta(item.type, item.meta);
                            const conflictKey = makeLogicalKey(item.type, conflictMeta);

                            await this.localAdapter.writeItem({ key: conflictKey, type: item.type, meta: conflictMeta }, remoteContent);
                            report.conflictCopies.push({ original: label, copy: safeLabel(conflictMeta) });
                            await pushLocalContent(item, remoteContent, remoteHash, conflictMeta);
                            await pushLocalContent(item, localContent, localHash);
                        }
                        opsSinceCheckpoint++;
                    } else if (item.action === 'delete-remote') {
                        if (this.options.safeDelete) {
                            // Safe delete mode: never silently erase remote data.
                            report.remoteDeletedSkipped.push(label);
                        } else if (item.remoteEntry) {
                            await this.webdav.deleteFile(item.remoteEntry.blobPath).catch(() => {});
                            manifest.entries[item.key] = {
                                ...item.remoteEntry,
                                deleted: true,
                                updatedAt: new Date().toISOString(),
                                updatedBy: this.options.deviceId,
                            };
                            manifestDirty = true;
                            pendingRemovedBaselines.push(item.key);
                            opsSinceCheckpoint++;
                        }
                    } else if (item.action === 'delete-local') {
                        if (this.options.safeDelete || typeof this.localAdapter.deleteItem !== 'function') {
                            report.remoteDeletedSkipped.push(label);
                        } else {
                            await this.localAdapter.deleteItem({ key: item.key, type: item.type, meta: item.meta });
                            pendingRemovedBaselines.push(item.key);
                        }
                    }

                    currentCompleted = true;
                    if (opsSinceCheckpoint >= this.options.checkpointEvery) {
                        await flushCheckpoint();
                    }
                } catch (err) {
                    if (err instanceof WebDavRateLimitError) {
                        report.partial = true;
                        report.rateLimited = true;
                        report.remainingCount = workQueue.length - (currentCompleted ? i + 1 : i);
                        report.errors.push({ key: item.key, message: err.message });
                        // Best-effort flush of completed items so next sync resumes seamlessly.
                        if (Object.keys(pendingBaselines).length > 0) {
                            await this.stateStore.setMany({ ...pendingBaselines });
                            for (const k of Object.keys(pendingBaselines)) delete pendingBaselines[k];
                        }
                        if (pendingRemovedBaselines.length > 0 && typeof this.stateStore.removeMany === 'function') {
                            await this.stateStore.removeMany([...pendingRemovedBaselines]);
                        }
                        break;
                    }
                    report.errors.push({ key: item.key, message: err?.message || String(err) });
                }
            }

            if (!report.rateLimited) {
                await flushCheckpoint();
            } else if (manifestDirty) {
                // Retry the same commit path so confirmed local deletions only run
                // after the corresponding device choices have reached WebDAV.
                try {
                    await flushCheckpoint();
                } catch {
                    // Leave files untouched if the manifest is still rate-limited.
                }
            }
        } finally {
            await this._releaseLock();
            report.finishedAt = new Date().toISOString();
            report.durationMs = Date.now() - startMs;
            report.requestsMade = this.webdav.requestCount - startReqCount;
            report.trafficUploadedBytes = Math.max(0, (this.webdav.bytesUploaded || 0) - startUpBytes);
            report.trafficDownloadedBytes = Math.max(0, (this.webdav.bytesDownloaded || 0) - startDownBytes);
            if (this.options.trafficState) {
                const baseTraffic = mergeTrafficStates(this.options.trafficState, report.remoteTraffic);
                const unaccUp = Math.max(0, (this.webdav.bytesUploaded || 0) - lastAccountedUpBytes);
                const unaccDown = Math.max(0, (this.webdav.bytesDownloaded || 0) - lastAccountedDownBytes);
                report.traffic = addTrafficUsage(baseTraffic, {
                    uploadedBytes: unaccUp,
                    downloadedBytes: unaccDown,
                });
            }
            if (typeof this.stateStore.appendLog === 'function') {
                await this.stateStore.appendLog({
                    ...report,
                    summary: `↑${report.uploadedCount} ↓${report.downloadedCount} 冲突${report.conflictCount} 错${report.errors.length} 待确认${report.pendingReview} 删除通知${report.noticesSent} 已处理${report.noticesHandled}`,
                }).catch(() => {});
            }
        }

        return report;
    }
}
