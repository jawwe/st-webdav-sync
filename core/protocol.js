/**
 * Shared sync protocol constants, manifest schema helpers, and deterministic serializers.
 */

export const PROTOCOL_VERSION = 1;
export const MANIFEST_FILE = 'manifest.json.gz';
export const LOCK_FILE = '.sync.lock';
export const BLOBS_DIR = 'blobs';

export const ENTITY_TYPES = Object.freeze({
    CHARACTER: 'character',
    CHAT: 'chat',
    GROUP: 'group',
    GROUP_CHAT: 'group_chat',
    WORLD: 'world',
});

/**
 * @typedef {'character' | 'chat' | 'group' | 'group_chat' | 'world'} EntityType
 */

/**
 * Return true for binary entity types uploaded verbatim without gzip wrapping.
 * @param {EntityType} type
 * @returns {boolean}
 */
export function isBinaryEntityType(type) {
    return type === ENTITY_TYPES.CHARACTER;
}

/**
 * @typedef {object} ManifestEntry
 * @property {string} key
 * @property {EntityType} type
 * @property {Record<string, any>} meta
 * @property {string} blobPath
 * @property {string} sha256
 * @property {number} rawSize
 * @property {number} gzSize
 * @property {number} mtime
 * @property {number} msgCount
 * @property {string} updatedAt
 * @property {string} updatedBy
 * @property {boolean} deleted
 */

/**
 * @typedef {object} SyncManifest
 * @property {number} version
 * @property {string} updatedAt
 * @property {string} updatedBy
 * @property {Record<string, ManifestEntry>} entries
 */

/**
 * Build a stable logical key for an entity.
 * @param {EntityType} type
 * @param {Record<string, any>} meta
 * @returns {string}
 */
export function makeLogicalKey(type, meta) {
    switch (type) {
        case ENTITY_TYPES.CHARACTER:
            return `character::${meta.avatar}`;
        case ENTITY_TYPES.CHAT:
            return `chat::${meta.characterDir}::${meta.chatName}`;
        case ENTITY_TYPES.GROUP:
            return `group::${meta.groupId}`;
        case ENTITY_TYPES.GROUP_CHAT:
            return `group_chat::${meta.chatId}`;
        case ENTITY_TYPES.WORLD:
            return `world::${meta.name}`;
        default:
            throw new Error(`Unknown entity type: ${type}`);
    }
}

/**
 * Strip non-ASCII / unsafe characters for human-readable ASCII blob filenames.
 * @param {string} raw
 * @param {number} [maxLen=20]
 * @returns {string}
 */
export function safeAsciiPrefix(raw, maxLen = 20) {
    const cleaned = String(raw || '')
        .replace(/[^a-zA-Z0-9_-]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, maxLen);
    return cleaned || 'item';
}

/**
 * Build a flat ASCII WebDAV blob path under `blobs/`.
 * @param {EntityType} entityType
 * @param {Record<string, any>} meta
 * @param {string} keyHashHex
 * @returns {string}
 */
export function makeBlobPath(entityType, meta, keyHashHex) {
    const shortHash = keyHashHex.slice(0, 16);
    switch (entityType) {
        case ENTITY_TYPES.CHARACTER: {
            const prefix = safeAsciiPrefix(meta?.characterDir || 'char', 16);
            return `${BLOBS_DIR}/ch_${prefix}_${shortHash}.png`;
        }
        case ENTITY_TYPES.CHAT: {
            const prefix = safeAsciiPrefix(meta?.characterDir || 'char', 16);
            return `${BLOBS_DIR}/c_${prefix}_${shortHash}.jsonl.gz`;
        }
        case ENTITY_TYPES.GROUP:
            return `${BLOBS_DIR}/g_${shortHash}.json.gz`;
        case ENTITY_TYPES.GROUP_CHAT:
            return `${BLOBS_DIR}/gc_${shortHash}.jsonl.gz`;
        case ENTITY_TYPES.WORLD: {
            const prefix = safeAsciiPrefix(meta?.name || 'world', 16);
            return `${BLOBS_DIR}/w_${prefix}_${shortHash}.json.gz`;
        }
        default:
            throw new Error(`Unknown entity type: ${entityType}`);
    }
}

/**
 * Serialize chat message/header records into canonical JSONL text.
 * @param {any[]} records
 * @returns {string}
 */
export function serializeJsonl(records) {
    if (!Array.isArray(records) || records.length === 0) return '';
    return records.map((row) => JSON.stringify(row)).join('\n') + '\n';
}

/**
 * Parse JSONL text into an array of records.
 * @param {string} text
 * @returns {any[]}
 */
export function parseJsonl(text) {
    if (!text) return [];
    const lines = String(text).split(/\r?\n/);
    const out = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        out.push(JSON.parse(line));
    }
    return out;
}

/**
 * Canonical JSON serialization for World Info / group definitions.
 * @param {any} obj
 * @returns {string}
 */
export function canonicalizeJson(obj) {
    return JSON.stringify(obj);
}

/**
 * Count message rows in a JSONL chat (excluding the header line when present).
 * @param {string} jsonlText
 * @returns {number}
 */
export function countJsonlMessages(jsonlText) {
    if (!jsonlText) return 0;
    const lines = String(jsonlText).split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length === 0) return 0;
    try {
        const first = JSON.parse(lines[0]);
        if (first && typeof first === 'object' && ('chat_metadata' in first || 'user_name' in first || 'character_name' in first)) {
            return Math.max(0, lines.length - 1);
        }
    } catch {
        // Ignore parse error and fall back to line count.
    }
    return lines.length;
}

/**
 * Format a filesystem-safe conflict suffix timestamp (YYYYMMDD-HHmmss).
 * @param {Date} [date]
 * @returns {string}
 */
export function formatConflictTimestamp(date = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * Build a conflict copy name safe across Windows/Linux/macOS/SillyTavern.
 * @param {string} originalName
 * @param {Date} [date]
 * @returns {string}
 */
export function makeConflictName(originalName, date = new Date()) {
    const ts = formatConflictTimestamp(date);
    return `${originalName} [conflict-${ts}]`;
}

/**
 * Build a conflict copy filename preserving its extension (e.g. "Alice.png" -> "Alice [conflict-...].png").
 * @param {string} filename
 * @param {Date} [date]
 * @returns {string}
 */
export function makeConflictFileName(filename, date = new Date()) {
    const str = String(filename || '');
    const dot = str.lastIndexOf('.');
    if (dot > 0) {
        const stem = str.slice(0, dot);
        const ext = str.slice(dot);
        return `${makeConflictName(stem, date)}${ext}`;
    }
    return makeConflictName(str, date);
}

/**
 * Create an empty manifest object.
 * @param {string} deviceId
 * @returns {SyncManifest}
 */
export function createEmptyManifest(deviceId) {
    return {
        version: PROTOCOL_VERSION,
        updatedAt: new Date().toISOString(),
        updatedBy: deviceId || 'unknown',
        entries: {},
    };
}

/**
 * Strip file extension from a character avatar filename.
 * @param {string} avatarFilename
 * @returns {string}
 */
export function avatarToCharacterDir(avatarFilename) {
    return String(avatarFilename || '').replace(/\.[^./\\]+$/, '');
}

/**
 * Strip `.jsonl` suffix from a chat filename if present.
 * @param {string} fileName
 * @returns {string}
 */
export function stripJsonlExt(fileName) {
    return String(fileName || '').replace(/\.jsonl$/i, '');
}

/**
 * Format bytes into human-readable MB/KB string.
 * @param {number} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}
