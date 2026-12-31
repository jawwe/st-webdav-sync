/**
 * SillyTavern & TauriTavern WebDAV Chat Sync extension entry point.
 * Zero-build native ESM compatible with SillyTavern's native Git URL Extension Installer.
 */

import { loadSettings, mountPanel } from './ui/panel.js';
import { startStaleGuard } from './ui/stale-guard.js';
import { watchVersions } from './ui/version-watch.js';
import { detectEnvironment } from './ui/st-adapter.js';

/**
 * Wait until SillyTavern (and TauriTavern host ABI if present) finishes booting.
 * @returns {Promise<void>}
 */
async function waitForHostReady() {
    const win = /** @type {any} */ (globalThis);
    if (win.__TAURITAVERN__?.ready) {
        await win.__TAURITAVERN__.ready;
    } else if (win.__TAURITAVERN_MAIN_READY__) {
        await win.__TAURITAVERN_MAIN_READY__;
    }

    for (let i = 0; i < 60; i++) {
        if (win.SillyTavern?.getContext && document.querySelector('#extensions_settings2, #extensions_settings')) {
            return;
        }
        await new Promise((r) => setTimeout(r, 250));
    }
}

async function init() {
    try {
        await waitForHostReady();
        const env = await detectEnvironment();
        const settings = loadSettings(env.isTauriTavern);
        const { runSync, panelBusy } = await mountPanel(env);
        watchVersions(env.serverPlugin.info?.version, panelBusy);

        if (env.serverPlugin.available) {
            startStaleGuard();
        }
        if (settings.autoPullOnStartup && settings.baseUrl) {
            // Delay slightly so startup UI stays snappy.
            setTimeout(() => {
                runSync({ pullOnly: true });
            }, 3000);
        }

        console.info('[WebDAV Sync] Initialized', env);
    } catch (err) {
        console.error('[WebDAV Sync] Failed to initialize:', err);
    }
}

init();
