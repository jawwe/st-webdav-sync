/**
 * Cross-runtime 3-way WebDAV Sync Engine with:
 * - Zero-PROPFIND single-manifest design
 * - Fast-path incremental hashing via quickSig
 * - Checkpointed resume on Jianguoyun 503 rate limits
 * - Keep-both conflict resolution (never silently loses messages)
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
 * @property {'push' | 'pull' | 'conflict' | 'delete-remote' | 'delete-local' | 'missing-character' | 'noop'} action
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
     *     listItems: (opts?: { includeCharacters?: boolean, includeChats?: boolean, includeGroups?: boolean, includeWorlds?: boolean }) => Promise<LocalItemDescriptor[]>,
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
     *     conflictStrategy?: 'keep-both' | 'prefer-remote' | 'prefer-local',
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
            conflictStrategy: options.conflictStrategy || 'keep-both',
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
    async _fetchManifest() {
        const bytes = await this.webdav.getBytes(MANIFEST_FILE);
        if (!bytes) {
            return createEmptyManifest(this.options.deviceId);
        }
        const json = await gunzipText(bytes);
        const parsed = JSON.parse(json);
        if (!parsed || typeof parsed !== 'object' || typeof parsed.entries !== 'object') {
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
            const baseRecord = baselines[key] || null;
            const type = localItem?.type || remoteEntry?.type || baseRecord?.type;
            if (!type) continue;
            const meta = localItem?.meta || remoteEntry?.meta || {};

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

            if (localHash && remoteHash && localHash === remoteHash) {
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
                    // Both sides have distinct files with no prior sync baseline -> keep both safely!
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

        const counts = {
            push: 0,
            pull: 0,
            conflict: 0,
            deleteRemote: 0,
            deleteLocal: 0,
            missingCharacter: 0,
            noop: 0,
        };
        for (const a of actions) {
            if (a.action === 'push') counts.push++;
            else if (a.action === 'pull') counts.pull++;
            else if (a.action === 'conflict') counts.conflict++;
            else if (a.action === 'delete-remote') counts.deleteRemote++;
            else if (a.action === 'delete-local') counts.deleteLocal++;
            else if (a.action === 'missing-character') counts.missingCharacter++;
            else counts.noop++;
        }

        return {
            manifest,
            actions,
            missingCharacters: Array.from(missingCharacters).sort(),
            counts,
        };
    }

    /**
     * Execute full or incremental sync (or dry-run preview).
     * @param {{ dryRun?: boolean, forceUnlock?: boolean, filterKeys?: Set<string> | string[] | null, pullOnly?: boolean }} [opts]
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
                actions: plan.actions
                    .filter((a) => a.action !== 'noop')
                    .map((a) => ({ action: a.action, key: a.key, type: a.type, label: safeLabel(a.meta) })),
            };
        }

        await this._acquireLock(Boolean(opts.forceUnlock));

        const report = {
            dryRun: false,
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
        let opsSinceCheckpoint = 0;

        try {
            const plan = await this.buildPlan({ filterKeys: opts.filterKeys });
            const { manifest } = plan;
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

            const workQueue = plan.actions.filter((a) => {
                if (a.action === 'noop' || a.action === 'missing-character') return false;
                if (pullOnly && (a.action === 'push' || a.action === 'delete-remote' || a.action === 'conflict')) return false;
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
                counts: plan.counts,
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
                if (Object.keys(pendingBaselines).length > 0) {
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
                    if (item.action === 'push') {
                        const content = item.localContent !== null
                            ? item.localContent
                            : await this.localAdapter.readItem(/** @type {LocalItemDescriptor} */ (item.localItem));
                        const hashHex = item.localHash || await sha256Hex(content);
                        await pushLocalContent(item, content, hashHex);
                        opsSinceCheckpoint++;
                    } else if (item.action === 'pull') {
                        const remoteEntry = /** @type {import('./protocol.js').ManifestEntry} */ (item.remoteEntry);
                        const content = await downloadRemoteContent(remoteEntry);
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
                        const localHash = item.localHash || await sha256Hex(localContent);

                        if (item.remoteEntry && !item.remoteEntry.deleted) {
                            const remoteContent = await downloadRemoteContent(item.remoteEntry);
                            const remoteHash = await sha256Hex(remoteContent);
                            const conflictMeta = buildConflictMeta(item.type, item.meta);
                            const conflictKey = makeLogicalKey(item.type, conflictMeta);

                            if (this.options.conflictStrategy === 'prefer-remote') {
                                // Backup local as conflict copy, overwrite canonical with remote.
                                await this.localAdapter.writeItem({ key: conflictKey, type: item.type, meta: conflictMeta }, localContent);
                                const written = await this.localAdapter.writeItem({ key: item.key, type: item.type, meta: item.remoteEntry.meta }, remoteContent);
                                report.updatedLocalKeys.push(item.key);
                                report.conflictCopies.push({ original: label, copy: safeLabel(conflictMeta) });
                                await pushLocalContent(item, localContent, localHash, conflictMeta);
                                pendingBaselines[item.key] = {
                                    key: item.key,
                                    type: item.type,
                                    baseHash: item.remoteEntry.sha256,
                                    localHash: item.remoteEntry.sha256,
                                    quickSig: written?.quickSig || '',
                                    blobPath: item.remoteEntry.blobPath,
                                    mtime: written?.mtime || Date.now(),
                                    msgCount: item.remoteEntry.msgCount || 0,
                                    lastSyncAt: new Date().toISOString(),
                                };
                            } else {
                                // 'keep-both' (default) or 'prefer-local':
                                // Save remote version as a conflict copy locally (and sync it up on keep-both) so nothing is lost.
                                await this.localAdapter.writeItem({ key: conflictKey, type: item.type, meta: conflictMeta }, remoteContent);
                                report.conflictCopies.push({ original: label, copy: safeLabel(conflictMeta) });
                                await pushLocalContent(item, localContent, localHash);
                                if (this.options.conflictStrategy === 'keep-both') {
                                    await pushLocalContent(item, remoteContent, remoteHash, conflictMeta);
                                }
                            }
                        } else {
                            // Remote was deleted while local was edited: keep local version & revive it!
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
                // Attempt saving manifest checkpoint even after rate limit hit; ignore if still blocked.
                try {
                    const curUp = this.webdav.bytesUploaded || 0;
                    const curDown = this.webdav.bytesDownloaded || 0;
                    await this._saveManifest(manifest, {
                        upDelta: Math.max(0, curUp - lastAccountedUpBytes),
                        downDelta: Math.max(0, curDown - lastAccountedDownBytes),
                    });
                    lastAccountedUpBytes = curUp;
                    lastAccountedDownBytes = curDown;
                    report.remoteTraffic = /** @type {any} */ (manifest).traffic || report.remoteTraffic;
                } catch {
                    // Already persisted local baselines; remote manifest will catch up safely on next run.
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
                    summary: `↑${report.uploadedCount} ↓${report.downloadedCount} 冲突${report.conflictCount} 错${report.errors.length}`,
                }).catch(() => {});
            }
        }

        return report;
    }
}
