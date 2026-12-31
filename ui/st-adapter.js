/**
 * SillyTavern & TauriTavern frontend adapter.
 * Uses only `globalThis.SillyTavern.getContext()` and persistent HTTP APIs
 * so it is immune to TauriTavern's windowed chat loading and works identically
 * when installed via the native Git URL extension installer.
 */

import {
    ENTITY_TYPES,
    avatarToCharacterDir,
    canonicalizeJson,
    makeLogicalKey,
    parseJsonl,
    serializeJsonl,
    stripJsonlExt,
} from '../core/protocol.js';

export const SERVER_PLUGIN_BASE = '/api/plugins/st-webdav-sync';

/**
 * Get SillyTavern context safely.
 * @returns {any}
 */
export function getStContext() {
    const st = /** @type {any} */ (globalThis).SillyTavern;
    if (!st || typeof st.getContext !== 'function') {
        throw new Error('SillyTavern.getContext() is not available yet');
    }
    return st.getContext();
}

/**
 * Build JSON request headers including CSRF token from SillyTavern.
 * @returns {Record<string, string>}
 */
export function getJsonHeaders() {
    const ctx = getStContext();
    const base = typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {};
    return {
        ...base,
        'Content-Type': 'application/json',
    };
}

/**
 * Detect whether we are running in TauriTavern and whether the optional Node Server Plugin is installed.
 * @returns {Promise<{ isTauriTavern: boolean, serverPlugin: { available: boolean, info?: any } }>}
 */
export async function detectEnvironment() {
    const isTauriTavern = Boolean(/** @type {any} */ (globalThis).__TAURITAVERN__);
    if (isTauriTavern) {
        return { isTauriTavern: true, serverPlugin: { available: false } };
    }

    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 2500) : null;
    try {
        const res = await fetch(`${SERVER_PLUGIN_BASE}/health`, {
            method: 'GET',
            headers: getJsonHeaders(),
            signal: controller?.signal,
        });
        if (res.ok) {
            const info = await res.json();
            if (info && info.ok) {
                return { isTauriTavern: false, serverPlugin: { available: true, info } };
            }
        }
    } catch {
        // Server plugin not installed or disabled — silently continue in pure frontend mode.
    } finally {
        if (timer) clearTimeout(timer);
    }

    return { isTauriTavern: false, serverPlugin: { available: false } };
}

/**
 * Get the logical key for the currently open chat (solo or group), or null if none.
 * @returns {string | null}
 */
export function getActiveChatKey() {
    const ctx = getStContext();
    if (ctx.groupId && Array.isArray(ctx.groups)) {
        const grp = ctx.groups.find((g) => g.id === ctx.groupId);
        if (grp?.chat_id) {
            return makeLogicalKey(ENTITY_TYPES.GROUP_CHAT, { chatId: stripJsonlExt(grp.chat_id) });
        }
    }
    if (ctx.characterId !== undefined && ctx.characterId !== null && Array.isArray(ctx.characters)) {
        const ch = ctx.characters[ctx.characterId];
        const chatName = stripJsonlExt(ctx.getCurrentChatId?.() || ch?.chat || '');
        if (ch?.avatar && chatName) {
            return makeLogicalKey(ENTITY_TYPES.CHAT, {
                characterDir: avatarToCharacterDir(ch.avatar),
                chatName,
            });
        }
    }
    return null;
}

/**
 * Reload active chat / world info lists cleanly after remote updates are pulled.
 * @param {string[]} updatedLocalKeys
 * @returns {Promise<{ reloadedChat: boolean, reloadedWorlds: boolean }>}
 */
export async function refreshUiAfterSync(updatedLocalKeys) {
    const ctx = getStContext();
    let reloadedChat = false;
    let reloadedWorlds = false;

    const activeKey = getActiveChatKey();
    if (activeKey && updatedLocalKeys.includes(activeKey)) {
        if (typeof ctx.reloadCurrentChat === 'function') {
            await ctx.reloadCurrentChat();
            reloadedChat = true;
        }
    }

    if (updatedLocalKeys.some((k) => k.startsWith('character::'))) {
        if (typeof ctx.getCharacters === 'function') {
            await ctx.getCharacters();
        }
    }

    if (updatedLocalKeys.some((k) => k.startsWith('world::'))) {
        if (typeof ctx.updateWorldInfoList === 'function') {
            await ctx.updateWorldInfoList();
            reloadedWorlds = true;
        }
    }

    return { reloadedChat, reloadedWorlds };
}

/**
 * Perform a POST JSON call against SillyTavern's backend API.
 * @param {string} url
 * @param {any} body
 * @returns {Promise<any>}
 */
async function postJson(url, body = {}) {
    const res = await fetch(url, {
        method: 'POST',
        headers: getJsonHeaders(),
        body: JSON.stringify(body),
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`POST ${url} failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
    }
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
        return res.json();
    }
    return res.text();
}

export class StFrontendAdapter {
    constructor() {
        /** @type {Map<string, { avatar: string, name: string, characterDir: string }>} */
        this._charMap = new Map();
        /** @type {Set<string>} */
        this._existingGroupIds = new Set();
    }

    /**
     * Refresh character directory map from backend.
     * @returns {Promise<Array<{ avatar: string, name: string, characterDir: string }>>}
     */
    async _loadCharacters() {
        const list = await postJson('/api/characters/all', {});
        this._charMap.clear();
        const chars = [];
        if (Array.isArray(list)) {
            for (const c of list) {
                if (!c?.avatar) continue;
                const characterDir = avatarToCharacterDir(c.avatar);
                const entry = {
                    avatar: c.avatar,
                    name: c.name || characterDir,
                    characterDir,
                };
                this._charMap.set(characterDir, entry);
                chars.push(entry);
            }
        }
        return chars;
    }

    /**
     * @returns {Promise<Set<string>>}
     */
    async listAvailableCharacters() {
        if (this._charMap.size === 0) {
            await this._loadCharacters();
        }
        return new Set(this._charMap.keys());
    }

    /**
     * Enumerate local character cards, solo chats, groups, group chats, and world info books.
     * @param {{ strict?: boolean, simple?: boolean, includeCharacters?: boolean, includeChats?: boolean, includeGroups?: boolean, includeWorlds?: boolean }} [opts]
     * @returns {Promise<import('../core/sync-engine.js').LocalItemDescriptor[]>}
     */
    async listItems(opts = {}) {
        const includeCharacters = opts.includeCharacters ?? false;
        const includeChats = opts.includeChats ?? true;
        const includeGroups = opts.includeGroups ?? true;
        const includeWorlds = opts.includeWorlds ?? true;
        /** @type {import('../core/sync-engine.js').LocalItemDescriptor[]} */
        const items = [];

        /** @type {Array<{ avatar: string, name: string, characterDir: string }>} */
        let chars = [];
        if (includeCharacters || includeChats) {
            chars = await this._loadCharacters();
        }

        if (includeCharacters) {
            for (const ch of chars) {
                if (!/\.png$/i.test(ch.avatar)) continue;
                const meta = {
                    avatar: ch.avatar,
                    characterDir: ch.characterDir,
                    name: ch.name,
                };
                items.push({
                    key: makeLogicalKey(ENTITY_TYPES.CHARACTER, meta),
                    type: ENTITY_TYPES.CHARACTER,
                    meta,
                    // `/api/characters/all` does not provide file size/mtime reliably;
                    // read PNG bytes to hash accurately when character sync is opted in.
                    quickSig: '',
                    mtime: Date.now(),
                });
            }
        }

        if (includeChats) {
            for (const ch of chars) {
                let chatList = [];
                try {
                    const res = await postJson('/api/characters/chats', {
                        avatar_url: ch.avatar,
                        simple: Boolean(opts.simple),
                    });
                    if (Array.isArray(res)) chatList = res;
                    else if (opts.strict && !res?.error) throw new Error('读取聊天列表失败');
                } catch (err) {
                    if (opts.strict) throw err;
                    continue;
                }
                for (const info of chatList) {
                    const rawName = typeof info === 'string' ? info : info?.file_name;
                    if (!rawName) continue;
                    const chatName = stripJsonlExt(rawName);
                    const fileSize = typeof info === 'object' ? String(info.file_size ?? '') : '';
                    const lastMes = typeof info === 'object' ? String(info.last_mes ?? '') : '';
                    const chatItems = typeof info === 'object' ? String(info.chat_items ?? '') : '';
                    const quickSig = fileSize || lastMes || chatItems ? `${fileSize}|${lastMes}|${chatItems}` : '';
                    const meta = {
                        characterDir: ch.characterDir,
                        avatarUrl: ch.avatar,
                        chName: ch.name,
                        chatName,
                    };
                    items.push({
                        key: makeLogicalKey(ENTITY_TYPES.CHAT, meta),
                        type: ENTITY_TYPES.CHAT,
                        meta,
                        quickSig,
                        msgCount: chatItems ? Number(chatItems) : undefined,
                        mtime: Date.parse(lastMes) || undefined,
                    });
                }
            }
        }

        if (includeGroups) {
            this._existingGroupIds.clear();
            let groups = [];
            try {
                const res = await postJson('/api/groups/all', {});
                if (Array.isArray(res)) groups = res;
                else if (opts.strict) throw new Error('无法获取群聊列表，已停止同步。');
            } catch (err) {
                if (opts.strict) throw err;
                groups = [];
            }

            /** @type {Set<string>} */
            const groupChatIds = new Set();

            for (const g of groups) {
                if (!g?.id) continue;
                const groupId = String(g.id);
                this._existingGroupIds.add(groupId);
                const meta = { groupId, name: g.name || groupId };
                const jsonSig = `${(g.chats || []).length}|${g.date_last_chat || ''}|${g.name || ''}|${(g.members || []).join(',')}`;
                items.push({
                    key: makeLogicalKey(ENTITY_TYPES.GROUP, meta),
                    type: ENTITY_TYPES.GROUP,
                    meta,
                    quickSig: jsonSig,
                    mtime: Number(g.date_last_chat || Date.now()),
                    _cachedData: g,
                });

                if (Array.isArray(g.chats)) {
                    for (const cid of g.chats) {
                        if (cid) groupChatIds.add(stripJsonlExt(String(cid)));
                    }
                }
                if (g.chat_id) groupChatIds.add(stripJsonlExt(String(g.chat_id)));
            }

            for (const chatId of groupChatIds) {
                const meta = { chatId };
                items.push({
                    key: makeLogicalKey(ENTITY_TYPES.GROUP_CHAT, meta),
                    type: ENTITY_TYPES.GROUP_CHAT,
                    meta,
                    // Group chat list endpoint does not expose mtime; always read full chat to hash accurately.
                    quickSig: '',
                    mtime: Date.now(),
                });
            }
        }

        if (includeWorlds) {
            const ctx = getStContext();
            let worldNames = Array.isArray(ctx.worldNames) ? [...ctx.worldNames] : [];
            if (worldNames.length === 0 && Array.isArray(ctx.world_names)) {
                worldNames = [...ctx.world_names];
            }
            if (worldNames.length === 0) {
                try {
                    const settings = await postJson('/api/settings/get', {});
                    if (Array.isArray(settings?.world_names)) {
                        worldNames = [...settings.world_names];
                    }
                } catch {
                    worldNames = [];
                }
            }

            for (const name of worldNames) {
                if (!name) continue;
                const meta = { name: String(name) };
                items.push({
                    key: makeLogicalKey(ENTITY_TYPES.WORLD, meta),
                    type: ENTITY_TYPES.WORLD,
                    meta,
                    // World Info JSONs are small and lack mtime in list API; read to hash accurately.
                    quickSig: '',
                    mtime: Date.now(),
                });
            }
        }

        return items;
    }

    /**
     * Read full canonical text or binary bytes for a local item from SillyTavern's persistent APIs.
     * @param {any} item
     * @returns {Promise<string | Uint8Array>}
     */
    async readItem(item) {
        switch (item.type) {
            case ENTITY_TYPES.CHARACTER: {
                const ctx = getStContext();
                const headers = typeof ctx.getRequestHeaders === 'function' ? { ...ctx.getRequestHeaders() } : {};
                delete headers['Content-Type'];
                delete headers['content-type'];
                const url = `/characters/${encodeURIComponent(item.meta.avatar)}`;
                const res = await fetch(url, { method: 'GET', headers });
                if (!res.ok) {
                    throw new Error(`GET ${url} failed (HTTP ${res.status})`);
                }
                return new Uint8Array(await res.arrayBuffer());
            }
            case ENTITY_TYPES.CHAT: {
                const { chName, chatName, avatarUrl } = item.meta;
                const data = await postJson('/api/chats/get', {
                    ch_name: chName,
                    file_name: chatName,
                    avatar_url: avatarUrl,
                });
                if (typeof data === 'string') return data;
                if (Array.isArray(data)) return serializeJsonl(data);
                return '';
            }
            case ENTITY_TYPES.GROUP: {
                const groupObj = item._cachedData;
                if (groupObj) return canonicalizeJson(groupObj);
                const all = await postJson('/api/groups/all', {});
                const found = Array.isArray(all) ? all.find((g) => String(g.id) === String(item.meta.groupId)) : null;
                if (!found) throw new Error(`Group not found: ${item.meta.groupId}`);
                return canonicalizeJson(found);
            }
            case ENTITY_TYPES.GROUP_CHAT: {
                const data = await postJson('/api/chats/group/get', { id: item.meta.chatId });
                if (typeof data === 'string') return data;
                if (Array.isArray(data)) return serializeJsonl(data);
                return '';
            }
            case ENTITY_TYPES.WORLD: {
                const data = await postJson('/api/worldinfo/get', { name: item.meta.name });
                return canonicalizeJson(data || { entries: {} });
            }
            default:
                throw new Error(`Unsupported entity type: ${item.type}`);
        }
    }

    /**
     * Persist downloaded content into SillyTavern via backend HTTP APIs.
     * @param {{ key: string, type: import('../core/protocol.js').EntityType, meta: Record<string, any> }} entry
     * @param {string | Uint8Array} content
     * @returns {Promise<import('../core/sync-engine.js').LocalItemDescriptor | void>}
     */
    async writeItem(entry, content) {
        switch (entry.type) {
            case ENTITY_TYPES.CHARACTER: {
                const ctx = getStContext();
                const headers = typeof ctx.getRequestHeaders === 'function' ? { ...ctx.getRequestHeaders() } : {};
                // Let the browser generate multipart/form-data boundary automatically.
                delete headers['Content-Type'];
                delete headers['content-type'];
                const bytes = content instanceof Uint8Array ? content : new Uint8Array(0);
                const plainBytes = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
                    ? bytes
                    : bytes.slice();
                const formData = new FormData();
                formData.append('avatar', new Blob([/** @type {any} */ (plainBytes)], { type: 'image/png' }), entry.meta.avatar);
                formData.append('file_type', 'png');
                formData.append('preserved_name', entry.meta.characterDir);

                const res = await fetch('/api/characters/import', {
                    method: 'POST',
                    headers,
                    body: formData,
                });
                if (!res.ok) {
                    const text = await res.text().catch(() => '');
                    throw new Error(`POST /api/characters/import failed (HTTP ${res.status}): ${text.slice(0, 200)}`);
                }
                const data = await res.json().catch(() => ({}));
                if (data?.error) {
                    throw new Error(`Character import failed (${entry.meta.avatar}): ${data.error}`);
                }

                // Register immediately so solo chats pulled in this same run find the character.
                this._charMap.set(entry.meta.characterDir, {
                    avatar: entry.meta.avatar,
                    name: entry.meta.name || entry.meta.characterDir,
                    characterDir: entry.meta.characterDir,
                });
                return {
                    key: entry.key,
                    type: entry.type,
                    meta: entry.meta,
                    quickSig: '',
                    mtime: Date.now(),
                };
            }
            case ENTITY_TYPES.CHAT: {
                const charInfo = this._charMap.get(entry.meta.characterDir);
                const avatarUrl = charInfo?.avatar || entry.meta.avatarUrl;
                const chName = charInfo?.name || entry.meta.chName;
                if (!avatarUrl) {
                    throw new Error(`Character card missing locally: ${entry.meta.characterDir}`);
                }
                const chatArray = parseJsonl(/** @type {string} */ (content));
                await postJson('/api/chats/save', {
                    ch_name: chName,
                    file_name: entry.meta.chatName,
                    chat: chatArray,
                    avatar_url: avatarUrl,
                    force: true,
                });
                return {
                    key: entry.key,
                    type: entry.type,
                    meta: entry.meta,
                    quickSig: '',
                    mtime: Date.now(),
                };
            }
            case ENTITY_TYPES.GROUP: {
                const obj = JSON.parse(/** @type {string} */ (content));
                const groupId = String(obj.id || entry.meta.groupId);
                if (this._existingGroupIds.has(groupId)) {
                    await postJson('/api/groups/edit', obj);
                } else {
                    await postJson('/api/groups/create', obj);
                    this._existingGroupIds.add(groupId);
                }
                return {
                    key: entry.key,
                    type: entry.type,
                    meta: entry.meta,
                    quickSig: '',
                    mtime: Date.now(),
                };
            }
            case ENTITY_TYPES.GROUP_CHAT: {
                const chatArray = parseJsonl(/** @type {string} */ (content));
                await postJson('/api/chats/group/save', {
                    id: entry.meta.chatId,
                    chat: chatArray,
                });
                return {
                    key: entry.key,
                    type: entry.type,
                    meta: entry.meta,
                    quickSig: '',
                    mtime: Date.now(),
                };
            }
            case ENTITY_TYPES.WORLD: {
                const data = JSON.parse(/** @type {string} */ (content));
                await postJson('/api/worldinfo/edit', {
                    name: entry.meta.name,
                    data,
                });
                return {
                    key: entry.key,
                    type: entry.type,
                    meta: entry.meta,
                    quickSig: '',
                    mtime: Date.now(),
                };
            }
            default:
                throw new Error(`Unsupported entity type: ${entry.type}`);
        }
    }

    /**
     * Delete a local item when safeDelete is explicitly disabled.
     * @param {{ key: string, type: import('../core/protocol.js').EntityType, meta: Record<string, any> }} entry
     */
    async deleteItem(entry) {
        switch (entry.type) {
            case ENTITY_TYPES.CHARACTER:
                await postJson('/api/characters/delete', {
                    avatar_url: entry.meta.avatar,
                    delete_chats: false,
                });
                this._charMap.delete(entry.meta.characterDir);
                break;
            case ENTITY_TYPES.CHAT: {
                const charInfo = this._charMap.get(entry.meta.characterDir);
                const deleted = await postJson('/api/chats/delete', {
                    chatfile: `${entry.meta.chatName}.jsonl`,
                    avatar_url: charInfo?.avatar || entry.meta.avatarUrl,
                });
                if (deleted?.error) throw new Error(String(deleted.error));
                break;
            }
            case ENTITY_TYPES.GROUP:
                await postJson('/api/groups/delete', { id: entry.meta.groupId });
                this._existingGroupIds.delete(String(entry.meta.groupId));
                break;
            case ENTITY_TYPES.GROUP_CHAT:
                await postJson('/api/chats/group/delete', { id: entry.meta.chatId });
                break;
            case ENTITY_TYPES.WORLD:
                await postJson('/api/worldinfo/delete', { name: entry.meta.name });
                break;
            default:
                break;
        }
    }
}
