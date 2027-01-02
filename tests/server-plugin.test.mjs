import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { FileStateStore, FsLocalAdapter, writeFileAtomic } from '../server-plugin/fs-adapter.mjs';
import { computeNextRun, parseTimeOfDay } from '../server-plugin/scheduler.mjs';
import { SyncEngine } from '../core/sync-engine.js';
import { WebDavClient } from '../core/webdav.js';
import { ENTITY_TYPES, MANIFEST_FILE, canonicalizeJson, makeLogicalKey, serializeJsonl } from '../core/protocol.js';
import { resolveTransport, syncBackend, postBackend } from '../ui/transport.js';

test('automatic transport prefers the backend and leaves explicit choices intact', async () => {
    assert.equal(resolveTransport('auto', { available: false }), 'st-proxy');
    assert.equal(resolveTransport('auto', { available: true }), 'server');
    for (const mode of ['st-proxy', 'direct', 'custom-proxy']) {
        assert.equal(resolveTransport(mode, { available: true }), mode);
    }
    await assert.rejects(syncBackend({ info: {} }, {}, { pullOnly: true }), /更新后端/);
    await assert.rejects(syncBackend({ info: { scopedSync: true } }, {}, { decisions: [] }), /差异确认/);
});

async function installPlugin(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stsync-install-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const plugins = path.join(root, 'plugins');
    await fs.mkdir(plugins);
    await fs.writeFile(path.join(plugins, 'package.json'), '{"type":"commonjs"}');
    const installer = fileURLToPath(new URL('../server-plugin/install.mjs', import.meta.url));
    execFileSync(process.execPath, [installer, root]);
    const entry = path.join(plugins, 'st-webdav-sync', 'index.mjs');
    const plugin = await import(pathToFileURL(entry).href);
    return { root, plugin };
}

test('installed server plugin loads under SillyTavern’s CommonJS plugins directory', async (t) => {
    const { plugin } = await installPlugin(t);
    assert.equal(plugin.info.id, 'st-webdav-sync');
    assert.equal(typeof plugin.init, 'function');
});

function memoryFetch() {
    const files = new Map();
    const fetchImpl = async (url, init = {}) => {
        const method = init.method || 'GET';
        const rel = decodeURIComponent(new URL(String(url)).pathname.replace(/^\/st-sync\//, ''));
        if (method === 'MKCOL') return new Response('', { status: 201 });
        if (method === 'GET') {
            return files.has(rel) ? new Response(files.get(rel), { status: 200 }) : new Response('', { status: 404 });
        }
        if (method === 'PUT') {
            const bytes = init.body instanceof Uint8Array
                ? new Uint8Array(init.body)
                : new Uint8Array(await new Response(init.body).arrayBuffer());
            files.set(rel, bytes);
            return new Response('', { status: 201 });
        }
        if (method === 'DELETE') {
            files.delete(rel);
            return new Response(null, { status: 204 });
        }
        return new Response('', { status: 405 });
    };
    return fetchImpl;
}

function createMemoryDav() {
    const fetchImpl = memoryFetch();
    return () => new WebDavClient({
        baseUrl: 'https://dav.mock.local/st-sync/',
        minIntervalMs: 0,
        fetchImpl,
    });
}

test('panel requests reach the installed backend and preserve scope and saved settings', async (t) => {
    const { root, plugin } = await installPlugin(t);
    const routes = new Map();
    const register = method => (route, handler) => routes.set(method + route, handler);
    await plugin.init({ get: register('GET'), post: register('POST') });
    const originalFetch = globalThis.fetch;
    t.after(async () => {
        globalThis.fetch = originalFetch;
        delete globalThis.SillyTavern;
        await plugin.exit();
    });
    const userDir = path.join(root, 'data', 'test-user');
    for (const name of ['first', 'second']) {
        await writeFileAtomic(path.join(userDir, 'chats', 'Alice', name + '.jsonl'), '{"mes":"hi"}\n');
    }
    const dav = memoryFetch();
    let failManifest = false;
    globalThis.SillyTavern = { getContext: () => ({}) };
    globalThis.fetch = async (url, init) => {
        if (url.startsWith('https://dav.mock.local/st-sync/')) {
            if (failManifest && init.method === 'PUT' && new URL(url).pathname.endsWith('/' + MANIFEST_FILE)) {
                return new Response('injected manifest failure', { status: 500 });
            }
            return dav(url, init);
        }
        assert.ok(url.startsWith('/api/plugins/st-webdav-sync/'), url);
        const req = { user: { directories: { root: userDir } }, body: JSON.parse(init.body) };
        let response;
        await routes.get(init.method + url.slice(url.lastIndexOf('/')))(req, {
            json(data) { response = Response.json(data); },
            status() { return this; },
        });
        return response;
    };
    const server = {};
    routes.get('GET/health')({}, { json(info) { server.info = info; } });
    const settings = { baseUrl: 'https://dav.mock.local/st-sync/', username: 'test', password: 'example', minIntervalMs: 0 };
    assert.equal((await postBackend('test', settings)).ok, true);
    assert.equal((await postBackend('config', settings)).ok, true);
    const preview = await syncBackend(server, settings, { dryRun: true });
    assert.equal(preview.counts.push, 2);
    const startup = await syncBackend(server, settings, { pullOnly: true });
    assert.equal(startup.uploadedCount, 0);
    const key = makeLogicalKey(ENTITY_TYPES.CHAT, { characterDir: 'Alice', chatName: 'first' });
    const detail = await syncBackend(server, settings, { dryRun: true, inspect: true, filterKeys: [key] });
    assert.equal(detail.actions[0].local.excerpt, 'hi');
    const current = await syncBackend(server, settings, { decisions: [{ ...detail.actions[0], choice: 'local' }] });
    assert.equal(current.uploadedCount, 1);
    const remaining = await syncBackend(server, settings, {});
    assert.equal(remaining.uploadedCount, 1);
    assert.equal((await postBackend('sync', {})).report.uploadedCount, 0);
    assert.equal(server.info.cleanupChats, true);
    const scan = await postBackend('cleanup', { operation: 'scan', settings });
    const [group] = scan.report.groups;
    const keep = group.versions.find(v => v.key === key);
    assert.equal((await postBackend('cleanup', { operation: 'apply', choices: [] })).ok, false);
    const cleanup = await postBackend('cleanup', { operation: 'apply', settings, choices: [{
        id: group.id, keepKey: keep.key, keepHash: keep.hash, keys: group.versions.map(v => v.key),
    }] });
    assert.deepEqual(cleanup.report.errors, []);
    assert.deepEqual(await fs.readdir(path.join(userDir, 'chats', 'Alice')), ['first.jsonl']);
    assert.equal((await postBackend('sync', {})).report.downloadedCount, 0);
    assert.equal(server.info.deviceDeletion, true);
    await writeFileAtomic(path.join(userDir, 'characters', 'Alice.png'), 'mock');
    await fs.unlink(path.join(userDir, 'chats', 'Alice', 'first.jsonl'));
    const deletion = await syncBackend(server, settings, {});
    assert.equal(deletion.noticesSent, 1);
    const ignored = await postBackend('ignored', { operation: 'list', settings });
    assert.deepEqual(ignored.report.rows.map(row => row.key), [key]);
    assert.equal((await syncBackend(server, settings, { pullOnly: true })).downloadedCount, 0);
    const restored = await postBackend('ignored', { operation: 'restore', settings, choices: ignored.report.rows });
    assert.equal(restored.report.restored, 1);
    assert.equal((await syncBackend(server, settings, { pullOnly: true })).downloadedCount, 1);

    // Same filename, shorter cloud version: exercise the real installed cleanup route
    // and filesystem adapter without touching an actual SillyTavern installation.
    const file = path.join(userDir, 'chats', 'Alice', 'same-name.jsonl');
    const short = serializeJsonl([{ mes: 'hello' }, { mes: 'go' }]);
    const long = short + serializeJsonl([{ mes: 'local continuation' }]);
    await writeFileAtomic(file, short);
    await syncBackend(server, settings, {});
    await writeFileAtomic(file, long);
    const sameScan = await postBackend('cleanup', { operation: 'scan', settings });
    const sameGroup = sameScan.report.groups.find(g => g.versions.some(v => v.name === 'same-name'));
    const cloud = sameGroup.versions.find(v => v.remote && !v.local);
    const choices = [{ id: sameGroup.id, keepKey: cloud.key, keepHash: cloud.hash, keys: sameGroup.versions.map(v => v.key) }];
    failManifest = true;
    const failed = await postBackend('cleanup', { operation: 'apply', settings, choices });
    assert.equal(failed.ok, false);
    assert.match(failed.error, /未改动本地聊天/);
    assert.equal(await fs.readFile(file, 'utf8'), long);
    assert.deepEqual((await fs.readdir(path.dirname(file))).sort(), ['first.jsonl', 'same-name.jsonl']);
    failManifest = false;
    const retried = await postBackend('cleanup', { operation: 'apply', settings, choices });
    assert.deepEqual(retried.report.errors, []);
    assert.equal(await fs.readFile(file, 'utf8'), short);
    assert.deepEqual((await fs.readdir(path.dirname(file))).sort(), ['first.jsonl', 'same-name.jsonl']);
});

test('FsLocalAdapter + FileStateStore sync solo chats, groups, group chats, and worlds', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'stsync-fs-test-'));
    try {
        const userA = path.join(tmpRoot, 'userA');
        const userB = path.join(tmpRoot, 'userB');

        // Seed userA
        await writeFileAtomic(path.join(userA, 'characters', 'Alice.png'), 'fake-png');
        await writeFileAtomic(path.join(userB, 'characters', 'Alice.png'), 'fake-png');

        const soloContent = serializeJsonl([
            { user_name: 'User', character_name: 'Alice', chat_metadata: { world_info: 'Lore1' } },
            { name: 'Alice', is_user: false, mes: 'Hi from disk!' },
        ]);
        const groupContent = canonicalizeJson({ id: 'g1', name: 'Party', members: ['Alice.png'], chats: ['gc1'] });
        const groupChatContent = serializeJsonl([
            { user_name: 'User', chat_metadata: {} },
            { name: 'Alice', is_user: false, mes: 'Group hello!' },
        ]);
        const worldContent = canonicalizeJson({ entries: { '0': { uid: 0, key: ['a'], content: 'World entry' } } });

        await writeFileAtomic(path.join(userA, 'chats', 'Alice', 'session1.jsonl'), soloContent);
        await writeFileAtomic(path.join(userA, 'groups', 'g1.json'), groupContent);
        await writeFileAtomic(path.join(userA, 'group chats', 'gc1.jsonl'), groupChatContent);
        await writeFileAtomic(path.join(userA, 'worlds', 'Lore1.json'), worldContent);

        const makeDav = createMemoryDav();
        const storeA = new FileStateStore(path.join(tmpRoot, 'stateA.json'));
        const storeB = new FileStateStore(path.join(tmpRoot, 'stateB.json'));
        const adapterA = new FsLocalAdapter(userA);
        const adapterB = new FsLocalAdapter(userB);

        const engineA = new SyncEngine({ webdav: makeDav(), localAdapter: adapterA, stateStore: storeA, options: { deviceId: 'srv-A' } });
        const engineB = new SyncEngine({ webdav: makeDav(), localAdapter: adapterB, stateStore: storeB, options: { deviceId: 'srv-B' } });

        const rA = await engineA.sync();
        assert.equal(rA.uploadedCount, 4);
        assert.equal(rA.errors.length, 0);

        // Second run on A uses quickSig and uploads nothing
        const rA2 = await engineA.sync();
        assert.equal(rA2.uploadedCount, 0);

        // B pulls all 4 items atomically onto disk
        const rB = await engineB.sync();
        assert.equal(rB.downloadedCount, 4);
        assert.equal(await fs.readFile(path.join(userB, 'chats', 'Alice', 'session1.jsonl'), 'utf8'), soloContent);
        assert.equal(await fs.readFile(path.join(userB, 'groups', 'g1.json'), 'utf8'), groupContent);
        assert.equal(await fs.readFile(path.join(userB, 'group chats', 'gc1.jsonl'), 'utf8'), groupChatContent);
        assert.equal(await fs.readFile(path.join(userB, 'worlds', 'Lore1.json'), 'utf8'), worldContent);

        // Verify persisted key exists in logs
        const logsB = await storeB.getLogs();
        assert.equal(logsB.length, 1);
        assert.ok(logsB[0].updatedLocalKeys.includes(makeLogicalKey(ENTITY_TYPES.CHAT, { characterDir: 'Alice', chatName: 'session1' })));
    } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
    }
});

test('FsLocalAdapter skips characters by default and syncs raw PNG bytes when enabled', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'stsync-char-test-'));
    try {
        const userA = path.join(tmpRoot, 'userA');
        const userB = path.join(tmpRoot, 'userB');
        const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe, 0x80]);

        await writeFileAtomic(path.join(userA, 'characters', 'Mika.png'), pngBytes);

        const makeDav = createMemoryDav();
        const storeA = new FileStateStore(path.join(tmpRoot, 'stateA.json'));
        const storeB = new FileStateStore(path.join(tmpRoot, 'stateB.json'));
        const adapterA = new FsLocalAdapter(userA);
        const adapterB = new FsLocalAdapter(userB);

        const defaultA = new SyncEngine({ webdav: makeDav(), localAdapter: adapterA, stateStore: storeA, options: { deviceId: 'A' } });
        const rDefault = await defaultA.sync();
        assert.equal(rDefault.uploadedCount, 0);

        const charA = new SyncEngine({ webdav: makeDav(), localAdapter: adapterA, stateStore: storeA, options: { deviceId: 'A', includeCharacters: true } });
        const charB = new SyncEngine({ webdav: makeDav(), localAdapter: adapterB, stateStore: storeB, options: { deviceId: 'B', includeCharacters: true } });

        const rA = await charA.sync();
        assert.equal(rA.uploadedCount, 1);
        const rB = await charB.sync();
        assert.equal(rB.downloadedCount, 1);

        const pulled = await fs.readFile(path.join(userB, 'characters', 'Mika.png'));
        assert.deepEqual(new Uint8Array(pulled), pngBytes);
    } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true });
    }
});

test('scheduler computes next daily HH:mm properly', () => {
    assert.deepEqual(parseTimeOfDay('05:30'), { hour: 5, minute: 30 });
    assert.deepEqual(parseTimeOfDay('invalid'), { hour: 5, minute: 0 });

    const morning = new Date(2026, 11, 30, 4, 0, 0);
    const nextSameDay = computeNextRun('05:00', morning);
    assert.equal(nextSameDay.getDate(), 30);
    assert.equal(nextSameDay.getHours(), 5);
    assert.equal(nextSameDay.getMinutes(), 0);

    const evening = new Date(2026, 11, 30, 20, 0, 0);
    const nextTomorrow = computeNextRun('05:00', evening);
    assert.equal(nextTomorrow.getDate(), 31);
    assert.equal(nextTomorrow.getHours(), 5);
    assert.equal(nextTomorrow.getMinutes(), 0);
});

test('FsLocalAdapter recovery chat survives a failed overwrite response and a new engine', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stsync-cleanup-recovery-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const makeDav = createMemoryDav();
    const userA = path.join(root, 'A');
    const userB = path.join(root, 'B');
    const adapterA = new FsLocalAdapter(userA);
    const adapterB = new FsLocalAdapter(userB);
    const stateA = path.join(root, 'stateA.json');
    const stateB = path.join(root, 'stateB.json');
    const chatDir = path.join(userB, 'chats', 'Alice');
    const filename = 'same-name.jsonl';
    const short = serializeJsonl([{ mes: 'hi' }, { mes: 'go' }]);
    const long = short + serializeJsonl([{ mes: 'local continuation' }]);
    await writeFileAtomic(path.join(userA, 'chats', 'Alice', filename), short);
    await writeFileAtomic(path.join(chatDir, filename), long);
    const engineA = new SyncEngine({ webdav: makeDav(), localAdapter: adapterA,
        stateStore: new FileStateStore(stateA), options: { deviceId: 'A' } });
    const engineB = new SyncEngine({ webdav: makeDav(), localAdapter: adapterB,
        stateStore: new FileStateStore(stateB), options: { deviceId: 'B' } });
    await engineA.sync();
    const { groups: [group] } = await engineB.cleanupChats();
    const keep = group.versions.find(v => v.remote && !v.local);
    const write = adapterB.writeItem.bind(adapterB);
    adapterB.writeItem = async (entry, content) => {
        const result = await write(entry, content);
        if (entry.key === keep.key) throw new Error('injected failure after filesystem replacement');
        return result;
    };
    await assert.rejects(engineB.cleanupChats([{ id: group.id, keepKey: keep.key, keepHash: keep.hash,
        keys: group.versions.map(v => v.key) }]), /恢复副本/);
    const names = await fs.readdir(chatDir);
    const recovery = names.find(name => name.startsWith('cleanup-recovery-'));
    assert.ok(recovery);
    assert.equal(await fs.readFile(path.join(chatDir, filename), 'utf8'), short);
    assert.equal(await fs.readFile(path.join(chatDir, recovery), 'utf8'), long);
    const fresh = new SyncEngine({ webdav: makeDav(), localAdapter: new FsLocalAdapter(userB),
        stateStore: new FileStateStore(stateB), options: { deviceId: 'B' } });
    assert.ok((await fresh.cleanupChats()).groups.some(g =>
        g.versions.some(v => v.name + '.jsonl' === recovery)));
});
