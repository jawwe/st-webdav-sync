/**
 * Stale-tab guard for Server Plugin mode.
 * If a browser tab stays open while the backend Server Plugin runs its 05:00 AM sync,
 * returning to the tab checks whether the active chat was updated and reloads it
 * automatically so stale in-memory messages cannot overwrite newly synced history.
 */

import { SERVER_PLUGIN_BASE, getActiveChatKey, getJsonHeaders, getStContext } from './st-adapter.js';

/**
 * Start watching tab visibility changes when connected to the backend Server Plugin.
 * @returns {() => void} cleanup callback
 */
export function startStaleGuard() {
    let lastCheckedSyncAt = '';
    let checking = false;

    const check = async () => {
        if (checking || document.visibilityState === 'hidden') return;
        checking = true;
        try {
            const url = lastCheckedSyncAt
                ? `${SERVER_PLUGIN_BASE}/status?since=${encodeURIComponent(lastCheckedSyncAt)}`
                : `${SERVER_PLUGIN_BASE}/status`;
            const res = await fetch(url, { method: 'GET', headers: getJsonHeaders() });
            if (!res.ok) return;
            const status = await res.json();
            if (!status?.lastSyncAt) return;

            // On initial check just record baseline timestamp.
            if (!lastCheckedSyncAt) {
                lastCheckedSyncAt = status.lastSyncAt;
                return;
            }

            if (status.lastSyncAt !== lastCheckedSyncAt) {
                lastCheckedSyncAt = status.lastSyncAt;
                const updatedKeys = Array.isArray(status.updatedKeysSince) ? status.updatedKeysSince : [];
                const activeKey = getActiveChatKey();
                const ctx = getStContext();

                if (activeKey && updatedKeys.includes(activeKey) && typeof ctx.reloadCurrentChat === 'function') {
                    await ctx.reloadCurrentChat();
                    globalThis.toastr?.info('检测到后台同步更新了当前聊天，已自动刷新最新记录。', 'WebDAV Sync');
                }
                if (updatedKeys.some((k) => k.startsWith('world::')) && typeof ctx.updateWorldInfoList === 'function') {
                    await ctx.updateWorldInfoList();
                }
            }
        } catch {
            // Silently ignore transient check failures.
        } finally {
            checking = false;
        }
    };

    const onVisibility = () => {
        if (document.visibilityState === 'visible') {
            check();
        }
    };

    document.addEventListener('visibilitychange', onVisibility);
    // Record initial backend sync timestamp after load.
    check();

    return () => {
        document.removeEventListener('visibilitychange', onVisibility);
    };
}
