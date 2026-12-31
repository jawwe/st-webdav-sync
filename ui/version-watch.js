import { EXTENSION_VERSION } from '../core/presets.js';
import { SERVER_PLUGIN_BASE, getJsonHeaders, getStContext } from './st-adapter.js';

const valid = version => typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version);

export function reloadTarget(frontend, backend, initialBackend) {
    if (!valid(frontend) || (initialBackend && !valid(backend))) return '';
    if (frontend === EXTENSION_VERSION && (!initialBackend || backend === initialBackend)) return '';
    return [EXTENSION_VERSION, initialBackend, frontend, backend].join(':');
}

function busy() {
    const ctx = getStContext();
    return document.hidden || (typeof ctx.isGenerating === 'function' ? ctx.isGenerating() : ctx.isGenerating)
        || ctx.streamingProcessor
        || document.querySelector('#send_textarea')?.value?.trim()
        || document.querySelector('dialog[open], .mes_edit_textarea, [contenteditable="true"]:focus')
        || document.activeElement?.matches('input, textarea:not(#send_textarea), select')
        || document.querySelector('#mes_stop, #send_form .mes_stop')?.getClientRects().length;
}

// Observe installed files, never the GitHub version: refreshing cannot install an update.
export function watchVersions(initialBackend, panelBusy) {
    let checking = false;
    let stopped = false;
    const key = 'st-webdav-sync:reload';
    const check = async () => {
        if (checking || stopped || document.hidden) return;
        checking = true;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        try {
            const read = async (url, headers = {}) => {
                const res = await fetch(url, { cache: 'no-store', headers, signal: controller.signal });
                if (!res.ok) throw new Error('Version unavailable');
                return res.json();
            };
            const [manifest, health] = await Promise.all([
                read(new URL('../manifest.json', import.meta.url)),
                initialBackend ? read(`${SERVER_PLUGIN_BASE}/health`, getJsonHeaders()) : null,
            ]);
            if (initialBackend && (!health?.ok || health.running)) return;
            const target = reloadTarget(manifest.version, health?.version, initialBackend);
            if (!target || sessionStorage.getItem(key) === target || panelBusy() || busy()) return;
            globalThis.toastr?.info('WebDAV 同步插件已更新，3 秒后刷新酒馆。', 'WebDAV Sync');
            await new Promise(resolve => setTimeout(resolve, 3000));
            if (stopped || panelBusy() || busy()) return;
            sessionStorage.setItem(key, target);
            location.reload();
        } catch {
            // The host may still be restarting. Retry on the next visible check.
        } finally {
            clearTimeout(timer);
            checking = false;
        }
    };
    const interval = setInterval(check, 60000);
    document.addEventListener('visibilitychange', check);
    return () => {
        stopped = true;
        clearInterval(interval);
        document.removeEventListener('visibilitychange', check);
    };
}
