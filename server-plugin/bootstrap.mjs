// Installed as plugins/st-webdav-sync/index.mjs. Keep application imports dynamic:
// each release needs a distinct ESM module graph, including its core/*.js files.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const releases = path.join(root, 'releases');
const repo = 'https://github.com/jawwe/st-webdav-sync';
const valid = v => typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v);
const compare = (a, b) => a.localeCompare(b, 'en', { numeric: true });
let active;

export const info = {
    id: 'st-webdav-sync',
    name: 'WebDAV Chat Sync',
    description: 'WebDAV chat and World Info synchronization',
};

async function enabled() {
    try {
        const { getConfigValue } = await import('../../src/util.js');
        return getConfigValue('enableServerPluginsAutoUpdate', true, 'boolean') === true;
    } catch {
        // Unknown host or unavailable configuration: do not download code.
        return false;
    }
}

async function download(current) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);
    async function read(url) {
        const response = await fetch(url, { signal: controller.signal, redirect: 'error' });
        if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`);
        return response.text();
    }
    let stage;
    try {
        // Resolve main once. All files, including the manifest, must use the same commit.
        const { sha } = JSON.parse(await read('https://api.github.com/repos/jawwe/st-webdav-sync/commits/main'));
        if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid GitHub commit');
        const base = `https://raw.githubusercontent.com/jawwe/st-webdav-sync/${sha}/`;
        const manifest = JSON.parse(await read(base + 'manifest.json'));
        if (!valid(manifest.version) || manifest.homePage !== repo) throw new Error('Invalid manifest');
        if (compare(manifest.version, current) <= 0) return null;
        const files = [
            'core/compress.js', 'core/hash.js', 'core/presets.js', 'core/protocol.js',
            'core/sync-engine.js', 'core/traffic.js', 'core/webdav.js',
            'server-plugin/index.mjs', 'server-plugin/fs-adapter.mjs', 'server-plugin/scheduler.mjs',
        ];
        const sources = await Promise.all(files.map(file => read(base + file)));
        await fs.mkdir(releases, { recursive: true });
        stage = await fs.mkdtemp(path.join(releases, '.download-'));
        await fs.mkdir(path.join(stage, 'core'));
        await fs.mkdir(path.join(stage, 'server-plugin'));
        await fs.writeFile(path.join(stage, 'package.json'), '{"type":"module"}');
        for (const [i, file] of files.entries()) await fs.writeFile(path.join(stage, file), sources[i]);
        await fs.rename(stage, path.join(releases, manifest.version));
        stage = null;
        return manifest.version;
    } finally {
        clearTimeout(timer);
        controller.abort();
        if (stage) await fs.rm(stage, { recursive: true, force: true });
    }
}

export async function init(router) {
    const bundled = (await fs.readFile(path.join(root, 'version.txt'), 'utf8')).trim();
    const dirs = await fs.readdir(releases, { withFileTypes: true }).catch(() => []);
    const versions = dirs.filter(d => d.isDirectory() && valid(d.name) && compare(d.name, bundled) > 0)
        .map(d => d.name).sort((a, b) => compare(b, a));
    const autoUpdate = await enabled();
    let updateStatus = autoUpdate ? 'current' : 'disabled';
    if (autoUpdate) {
        try {
            const next = await download(versions[0] || bundled);
            if (next) {
                versions.unshift(next);
                updateStatus = 'updated';
            }
        } catch (err) {
            updateStatus = 'offline';
            console.warn('[st-webdav-sync] Update skipped:', err.message);
        }
    }
    for (const version of [...versions, bundled]) {
        const dir = version === bundled ? root : path.join(releases, version);
        let plugin;
        try {
            plugin = await import(pathToFileURL(path.join(dir, 'server-plugin/index.mjs')).href);
            if (plugin.info?.id !== info.id || plugin.version !== version || typeof plugin.exit !== 'function') {
                throw new Error('Incompatible backend');
            }
            // Register only after initialization succeeds so fallback cannot duplicate routes.
            const routes = [];
            const collect = method => (...args) => routes.push([method, args]);
            await plugin.init({ get: collect('get'), post: collect('post') }, {
                dataDir: path.join(root, 'server-plugin'), updateStatus,
            });
            active = plugin;
            for (const [method, args] of routes) router[method](...args);
            console.info(`[st-webdav-sync] v${version} (${updateStatus})`);
            return;
        } catch (err) {
            await plugin?.exit?.();
            if (version === bundled || active) throw err;
            updateStatus = 'fallback';
            console.warn(`[st-webdav-sync] Cannot load v${version}:`, err.message);
        }
    }
}

export async function exit() {
    await active?.exit();
    active = null;
}
