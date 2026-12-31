import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXTENSION_VERSION, REPO_URL } from '../core/presets.js';
import { reloadTarget, watchVersions } from '../ui/version-watch.js';

const repo = fileURLToPath(new URL('../', import.meta.url));
const sha = 'a'.repeat(40);
const next = '90.10.1';

async function fixture(t) {
    const host = await fs.mkdtemp(path.join(os.tmpdir(), 'stws-update-'));
    const root = path.join(host, 'plugins', 'st-webdav-sync');
    const data = path.join(root, 'server-plugin');
    const original = globalThis.fetch;
    t.after(async () => {
        globalThis.fetch = original;
        await fs.rm(host, { recursive: true, force: true });
    });
    await fs.mkdir(path.join(host, 'src'));
    await fs.writeFile(path.join(host, 'src', 'util.js'),
        'exports.getConfigValue = key => key === "enableServerPluginsAutoUpdate";');
    const install = () => execFileSync(process.execPath, [path.join(repo, 'server-plugin/install.mjs'), host]);
    install();
    await fs.writeFile(path.join(data, 'config.json'), '{"username":"saved","password":"secret"}');
    await fs.mkdir(path.join(data, 'state'));
    await fs.writeFile(path.join(data, 'state/sync-state.json'), '{"logs":[]}');
    let count = 0;
    async function start() {
        const entry = pathToFileURL(path.join(root, 'index.mjs')).href;
        const backend = await import(entry + '?start=' + count++);
        const routes = new Map();
        await backend.init({
            get(route, handler) {
                assert.ok(!routes.has(route));
                routes.set(route, handler);
            },
            post() {},
        });
        const read = route => {
            let value;
            routes.get(route)({}, { json(data) { value = data; } });
            return value;
        };
        const health = read('/health');
        const { config } = read('/config');
        await backend.exit();
        assert.equal(config.username, 'saved');
        assert.equal(config.hasPassword, true);
        assert.equal(config.password, undefined);
        assert.equal(await fs.readFile(path.join(data, 'state/sync-state.json'), 'utf8'), '{"logs":[]}');
        return health;
    }
    return { root, install, start };
}

function mockGitHub(mode) {
    globalThis.fetch = async (url, { signal }) => {
        assert.ok(signal);
        if (mode === 'offline') throw new Error('Offline');
        if (url === 'https://api.github.com/repos/jawwe/st-webdav-sync/commits/main') return Response.json({ sha });
        const prefix = 'https://raw.githubusercontent.com/jawwe/st-webdav-sync/' + sha + '/';
        assert.ok(url.startsWith(prefix));
        const file = url.slice(prefix.length);
        if (file === 'manifest.json') return Response.json({ version: next, homePage: REPO_URL });
        if (mode === 'partial' && file === 'core/hash.js') return new Response(null, { status: 503 });
        if (mode === 'broken' && file === 'core/hash.js') return new Response('broken syntax!');
        const source = await fs.readFile(path.join(repo, file), 'utf8');
        return new Response(source.replace(EXTENSION_VERSION, next));
    };
}

test('startup installs one pinned release, preserves data and reuses it offline', async t => {
    const { start, install } = await fixture(t);
    install();
    mockGitHub('online');
    const first = await start();
    assert.equal(first.version, next);
    assert.equal(first.updateStatus, 'updated');
    assert.equal((await start()).updateStatus, 'current');
    mockGitHub('offline');
    assert.equal((await start()).version, next);
});

test('partial downloads and invalid modules leave the bundled backend working', async t => {
    const { start } = await fixture(t);
    mockGitHub('partial');
    assert.equal((await start()).version, EXTENSION_VERSION);
    mockGitHub('broken');
    const result = await start();
    assert.equal(result.updateStatus, 'fallback');
    assert.equal(result.version, EXTENSION_VERSION);
});

test('refresh only on an installed version change, including frontend-only installations', () => {
    assert.equal(reloadTarget(EXTENSION_VERSION, next, next), '');
    assert.equal(reloadTarget(next, undefined, EXTENSION_VERSION), '');
    assert.equal(reloadTarget('invalid', next, EXTENSION_VERSION), '');
    assert.ok(reloadTarget(next, undefined, undefined));
    assert.ok(reloadTarget(EXTENSION_VERSION, next, undefined));
    assert.ok(reloadTarget(EXTENSION_VERSION, next, EXTENSION_VERSION));
});

test('visible page delays reload for drafts, generation and sync, then reloads once', async t => {
    let check, draft = 'unsent', generating = false, running = false, dirty = false, reloads = 0;
    const storage = new Map();
    const mocks = {
        document: {
            hidden: false,
            querySelector: s => s === '#send_textarea' ? { value: draft } : null,
            addEventListener() {}, removeEventListener() {},
        },
        location: { reload: () => reloads++ },
        sessionStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) },
        SillyTavern: { getContext: () => ({ isGenerating: () => generating }) },
        fetch: async url => Response.json(url instanceof URL
            ? { version: EXTENSION_VERSION } : { ok: true, version: next, running }),
        setInterval: fn => { check = fn; },
        setTimeout: (fn, delay) => { if (delay === 3000) fn(); },
    };
    for (const [name, value] of Object.entries(mocks)) {
        const before = Object.getOwnPropertyDescriptor(globalThis, name);
        Object.defineProperty(globalThis, name, { configurable: true, value });
        t.after(() => {
            if (before) Object.defineProperty(globalThis, name, before);
            else delete globalThis[name];
        });
    }
    const stop = watchVersions(EXTENSION_VERSION, () => dirty);
    await check();
    draft = '';
    generating = true;
    await check();
    generating = false;
    running = true;
    await check();
    running = false;
    dirty = true;
    await check();
    assert.equal(reloads, 0);
    dirty = false;
    await check();
    await check();
    assert.equal(reloads, 1);
    stop();
});
