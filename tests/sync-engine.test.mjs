import test from 'node:test';
import assert from 'node:assert/strict';
import { WebDavClient } from '../core/webdav.js';
import { SyncEngine } from '../core/sync-engine.js';
import { defaultChoice } from '../ui/review.js';
import {
    ENTITY_TYPES,
    MANIFEST_FILE,
    canonicalizeJson,
    makeLogicalKey,
    serializeJsonl,
} from '../core/protocol.js';

/**
 * Create an in-memory WebDAV mock server with optional PUT rate-limit injection.
 */
function createMockDavServer() {
    /** @type {Map<string, Uint8Array>} */
    const files = new Map();
    /** @type {Array<{ method: string, path: string }>} */
    const log = [];
    let failPutAfter = Infinity;
    let putCounter = 0;

    const extractRelPath = (url) => {
        const u = new URL(String(url));
        return decodeURIComponent(u.pathname.replace(/^\/st-sync\//, ''));
    };

    const fetchImpl = async (url, init = {}) => {
        const method = init.method || 'GET';
        const relPath = extractRelPath(url);
        log.push({ method, path: relPath });

        if (method === 'MKCOL') {
            return new Response('', { status: 201 });
        }
        if (method === 'GET') {
            const data = files.get(relPath);
            if (!data) return new Response('', { status: 404 });
            return new Response(data, { status: 200 });
        }
        if (method === 'PUT') {
            if (relPath !== '.sync.lock' && putCounter >= failPutAfter) {
                return new Response('<s:exception>BlockedTemporarily</s:exception>', { status: 503 });
            }
            const body = init.body instanceof Uint8Array
                ? new Uint8Array(init.body)
                : new Uint8Array(await new Response(init.body).arrayBuffer());
            files.set(relPath, body);
            if (relPath !== '.sync.lock') putCounter++;
            return new Response('', { status: 201 });
        }
        if (method === 'DELETE') {
            files.delete(relPath);
            return new Response(null, { status: 204 });
        }
        return new Response('', { status: 405 });
    };

    return {
        files,
        log,
        setFailPutAfter(limit) {
            putCounter = 0;
            failPutAfter = limit;
        },
        resetLog() {
            log.length = 0;
        },
        createClient() {
            return new WebDavClient({
                baseUrl: 'https://dav.mock.local/st-sync/',
                minIntervalMs: 0,
                maxRetries: 0,
                retryBaseMs: 50,
                fetchImpl,
            });
        },
    };
}

/**
 * Create an in-memory local adapter + state store simulating a device.
 */
function createMockDevice(deviceId, availableChars = ['Alice']) {
    /** @type {Map<string, { type: any, meta: any, content: string, mtime: number, version: number }>} */
    const items = new Map();
    /** @type {Set<string>} */
    const chars = new Set(availableChars);
    /** @type {Record<string, any>} */
    let baselines = {};
    /** @type {any[]} */
    const logs = [];

    const setItem = (type, meta, content) => {
        const key = makeLogicalKey(type, meta);
        const prev = items.get(key);
        const version = (prev?.version || 0) + 1;
        items.set(key, { type, meta, content, mtime: Date.now() + version, version });
        return key;
    };

    const lenOf = (content) => (content instanceof Uint8Array ? content.byteLength : String(content).length);

    const localAdapter = {
        async listItems() {
            return Array.from(items.entries()).map(([key, v]) => ({
                key,
                type: v.type,
                meta: v.meta,
                quickSig: `${v.version}:${lenOf(v.content)}`,
                mtime: v.mtime,
            }));
        },
        async readItem(item) {
            const v = items.get(item.key);
            if (!v) throw new Error(`Missing local item: ${item.key}`);
            return v.content;
        },
        async writeItem(entry, content) {
            const key = setItem(entry.type, entry.meta, content);
            const v = items.get(key);
            return {
                key,
                type: v.type,
                meta: v.meta,
                quickSig: `${v.version}:${lenOf(v.content)}`,
                mtime: v.mtime,
            };
        },
        async deleteItem(entry) {
            items.delete(entry.key);
        },
        async listAvailableCharacters() {
            return new Set(chars);
        },
    };

    const stateStore = {
        async getAll() {
            return { ...baselines };
        },
        async setMany(records) {
            baselines = { ...baselines, ...records };
        },
        async removeMany(keys) {
            for (const k of keys) delete baselines[k];
        },
        async appendLog(entry) {
            logs.push(entry);
        },
    };

    return { deviceId, items, chars, localAdapter, stateStore, logs, setItem };
}

function cleanupDevice(dav, id) {
    const device = createMockDevice(id, ['Alice', 'Bob']);
    const engine = new SyncEngine({ ...device, webdav: dav.createClient(), options: { deviceId: id } });
    const add = (chatName, messages, characterDir = 'Alice') => device.setItem(ENTITY_TYPES.CHAT,
        { characterDir, chatName, avatarUrl: characterDir + '.png' }, serializeJsonl([
            { user_name: 'User', chat_metadata: { device: id } },
            ...messages.map((mes, i) => ({ is_user: i % 2 === 1, mes, send_date: id })),
        ]));
    return { ...device, engine, add };
}

function keepVersion(group, keep) {
    return [{ id: group.id, keys: group.versions.map(v => v.key), keepKey: keep.key, keepHash: keep.hash }];
}

test('cleanup separates characters, branches and greeting-only prefixes; scanning is read-only', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    a.add('opening', ['hi']);
    a.add('common', ['hi', 'go']);
    a.add('one', ['hi', 'go', 'left']);
    a.add('two', ['hi', 'go', 'right']);
    a.add('longer', ['hi', 'go', 'right', 'yes']);
    a.add('other', ['hi', 'go', 'right'], 'Bob');
    const { groups } = await a.engine.cleanupChats();
    assert.equal(groups.length, 1);
    assert.deepEqual(groups[0].versions.map(v => v.name).sort(), ['longer', 'two']);
    assert.ok(dav.log.every(r => r.method === 'GET'));
    assert.equal(a.items.size, 6);
});

test('cleanup retires duplicates locally and on WebDAV, including copies on a third stale device', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    const b = cleanupDevice(dav, 'B');
    const c = cleanupDevice(dav, 'C');
    const old = a.add('early', ['hi', 'go']);
    const latest = a.add('latest', ['hi', 'go', 'ok']);
    await a.engine.sync();
    await b.engine.sync();
    c.add('early', ['hi', 'go']); // No sync baseline; same story but different metadata.
    const { groups } = await b.engine.cleanupChats();
    const choice = keepVersion(groups[0], groups[0].versions.find(v => v.key === latest));
    const done = await b.engine.cleanupChats(choice);
    assert.deepEqual(done.errors, []);
    assert.equal(b.items.has(old), false);
    assert.equal(b.items.has(latest), true);
    assert.equal([...dav.files.keys()].filter(k => k.startsWith('blobs/')).length, 1);
    assert.equal((await b.engine.sync()).downloadedCount, 0);
    assert.equal((await a.engine.sync()).uploadedCount, 0);
    assert.equal((await c.engine.sync()).uploadedCount, 0);
    assert.equal((await b.engine.sync({ dryRun: true })).actions.length, 0);
    const fresh = cleanupDevice(dav, 'new');
    await fresh.engine.sync();
    assert.deepEqual([...fresh.items.keys()], [latest]);
});

for (const side of ['local', 'remote']) {
    test('cleanup can choose a ' + side + '-only keeper and establish it on both sides', async () => {
        const dav = createMockDavServer();
        const a = cleanupDevice(dav, 'A');
        const b = cleanupDevice(dav, 'B');
        a.add('remote', ['hi', 'yes']);
        await a.engine.sync();
        b.add('local', ['hi', 'yes', 'new']);
        const { groups: [group] } = await b.engine.cleanupChats();
        const keep = group.versions.find(v => v[side]);
        const result = await b.engine.cleanupChats(keepVersion(group, keep));
        assert.deepEqual(result.errors, []);
        assert.deepEqual([...b.items.keys()], [keep.key]);
        const fresh = cleanupDevice(dav, 'fresh');
        await fresh.engine.sync();
        assert.deepEqual([...fresh.items.keys()], [keep.key]);
        assert.equal(fresh.items.get(keep.key).content, b.items.get(keep.key).content);
        assert.equal((await b.engine.sync({ dryRun: true })).actions.length, 0);
    });
}

test('cleanup rejects stale selections and preserves files on manifest commit failure', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    a.add('first', ['hi', 'go']);
    a.add('second', ['hi', 'go', 'yes']);
    await a.engine.sync();
    const { groups: [group] } = await a.engine.cleanupChats();
    const plan = keepVersion(group, group.versions[0]);
    dav.setFailPutAfter(0);
    await assert.rejects(a.engine.cleanupChats(plan));
    assert.equal(a.items.size, 2);
    assert.equal([...dav.files.keys()].filter(k => k.startsWith('blobs/')).length, 2);
    dav.setFailPutAfter(Infinity);
    a.add('second', ['hi', 'go', 'yes', 'changed']);
    await assert.rejects(a.engine.cleanupChats(plan), /重新扫描/);
    assert.equal(a.items.size, 2);
    assert.equal(dav.files.has('.sync.lock'), false);
});

test('cleanup distinguishes local and cloud revisions under one filename and refuses divergent siblings', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    const b = cleanupDevice(dav, 'B');
    const key = a.add('story', ['hello', 'go']);
    await a.engine.sync();
    b.add('story', ['hello', 'go', 'left']);
    const { groups: [group] } = await b.engine.cleanupChats();
    assert.equal(group.versions.length, 2);
    const result = await b.engine.cleanupChats(keepVersion(group, group.versions.find(v => v.local)));
    assert.deepEqual(result.errors, []);
    assert.equal([...dav.files.keys()].filter(k => k.startsWith('blobs/')).length, 1);
    const fresh = cleanupDevice(dav, 'C');
    await fresh.engine.sync();
    assert.equal(fresh.items.get(key).content, b.items.get(key).content);
    a.add('story', ['hello', 'go', 'right']);
    a.add('extra', ['hello', 'go', 'right', 'later']);
    assert.equal((await a.engine.cleanupChats()).groups.length, 0);
});

test('cleanup only processes selected groups and never touches unrelated same-character chats', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    for (const name of ['one', 'two']) {
        a.add(name, ['hello', name]);
        a.add(name + ' longer', ['hello', name, 'more']);
    }
    const { groups } = await a.engine.cleanupChats();
    assert.equal(groups.length, 2);
    const group = groups.find(g => g.versions.some(v => v.name === 'one'));
    await a.engine.cleanupChats(keepVersion(group, group.versions.find(v => v.name === 'one')));
    assert.deepEqual([...a.items.values()].map(v => v.meta.chatName).sort(), ['one', 'two', 'two longer']);
    assert.equal((await a.engine.cleanupChats()).groups.length, 1);
});

test('full initial sync, zero-change incremental sync, and single-file incremental sync', async () => {
    const dav = createMockDavServer();
    const devA = createMockDevice('linux-st', ['Alice']);
    const devB = createMockDevice('laptop-tt', ['Alice']);

    const chatText = serializeJsonl([
        { user_name: 'User', character_name: 'Alice', chat_metadata: { world_info: 'Wonderland' } },
        ...Array.from({ length: 30 }, (_, i) => ({
            name: i % 2 === 0 ? 'User' : 'Alice',
            is_user: i % 2 === 0,
            mes: `Repeated story paragraph ${i}: Alice looked at the glowing clocktower.`,
        })),
    ]);
    const groupObj = { id: 'grp-1', name: 'Tea Party', members: ['Alice.png'], chats: ['gc-1'] };
    const groupChatText = serializeJsonl([
        { user_name: 'User', chat_metadata: {} },
        { name: 'Alice', is_user: false, mes: 'Welcome to the tea party!' },
    ]);
    const worldObj = { entries: { '0': { uid: 0, key: ['clock'], content: 'A huge glowing tower.' } } };

    const chatKey = devA.setItem(ENTITY_TYPES.CHAT, { characterDir: 'Alice', avatarUrl: 'Alice.png', chName: 'Alice', chatName: 'chat1' }, chatText);
    devA.setItem(ENTITY_TYPES.GROUP, { groupId: 'grp-1', name: 'Tea Party' }, canonicalizeJson(groupObj));
    devA.setItem(ENTITY_TYPES.GROUP_CHAT, { chatId: 'gc-1' }, groupChatText);
    const worldKey = devA.setItem(ENTITY_TYPES.WORLD, { name: 'Wonderland' }, canonicalizeJson(worldObj));

    const engineA = new SyncEngine({
        webdav: dav.createClient(),
        localAdapter: devA.localAdapter,
        stateStore: devA.stateStore,
        options: { deviceId: devA.deviceId },
    });

    // 1. Initial full sync from Device A
    const r1 = await engineA.sync();
    assert.equal(r1.uploadedCount, 4);
    assert.equal(r1.downloadedCount, 0);
    assert.equal(r1.errors.length, 0);
    assert.ok(r1.uploadedGzBytes < r1.uploadedRawBytes, 'Gzip should reduce uploaded bytes');

    // 2. Zero-change incremental sync — ONLY reads manifest + lock (0 blob PUT/GET)
    dav.resetLog();
    const r2 = await engineA.sync();
    assert.equal(r2.uploadedCount, 0);
    assert.equal(r2.downloadedCount, 0);
    const manifestGets = dav.log.filter((l) => l.method === 'GET' && l.path === MANIFEST_FILE);
    const manifestPuts = dav.log.filter((l) => l.method === 'PUT' && l.path === MANIFEST_FILE);
    const blobOps = dav.log.filter((l) => l.path.startsWith('blobs/'));
    assert.equal(manifestGets.length, 1);
    assert.equal(manifestPuts.length, 0);
    assert.equal(blobOps.length, 0);

    // 3. Device B pulls everything
    const engineB = new SyncEngine({
        webdav: dav.createClient(),
        localAdapter: devB.localAdapter,
        stateStore: devB.stateStore,
        options: { deviceId: devB.deviceId },
    });
    const r3 = await engineB.sync();
    assert.equal(r3.downloadedCount, 4);
    assert.equal(devB.items.get(chatKey)?.content, chatText);
    assert.equal(devB.items.get(worldKey)?.content, canonicalizeJson(worldObj));

    // 4. Device B edits 1 chat + 1 world info -> only 2 blobs uploaded
    dav.resetLog();
    const editedChat = chatText + JSON.stringify({ name: 'User', is_user: true, mes: 'New turn from laptop' }) + '\n';
    const editedWorld = canonicalizeJson({ entries: { '0': { uid: 0, key: ['clock', 'tower'], content: 'Updated lore.' } } });
    devB.setItem(ENTITY_TYPES.CHAT, { characterDir: 'Alice', avatarUrl: 'Alice.png', chName: 'Alice', chatName: 'chat1' }, editedChat);
    devB.setItem(ENTITY_TYPES.WORLD, { name: 'Wonderland' }, editedWorld);
    const r4 = await engineB.sync();
    assert.equal(r4.uploadedCount, 2);
    assert.equal(dav.log.filter((l) => l.method === 'PUT' && l.path.startsWith('blobs/')).length, 2);
});

test('keep-both conflict preserves both versions without data loss', async () => {
    const dav = createMockDavServer();
    const devA = createMockDevice('linux-st', ['Alice']);
    const devB = createMockDevice('laptop-tt', ['Alice']);

    const baseChat = serializeJsonl([
        { user_name: 'User', character_name: 'Alice', chat_metadata: {} },
        { name: 'Alice', is_user: false, mes: 'Hello!' },
    ]);
    const meta = { characterDir: 'Alice', avatarUrl: 'Alice.png', chName: 'Alice', chatName: 'session1' };
    const chatKey = devA.setItem(ENTITY_TYPES.CHAT, meta, baseChat);

    const engineA = new SyncEngine({ webdav: dav.createClient(), localAdapter: devA.localAdapter, stateStore: devA.stateStore, options: { deviceId: 'A' } });
    const engineB = new SyncEngine({ webdav: dav.createClient(), localAdapter: devB.localAdapter, stateStore: devB.stateStore, options: { deviceId: 'B' } });

    await engineA.sync();
    await engineB.sync();

    // Diverge on both sides
    const chatA = baseChat + JSON.stringify({ name: 'User', is_user: true, mes: 'From server A' }) + '\n';
    const chatB = baseChat + JSON.stringify({ name: 'User', is_user: true, mes: 'From laptop B' }) + '\n';
    devA.setItem(ENTITY_TYPES.CHAT, meta, chatA);
    devB.setItem(ENTITY_TYPES.CHAT, meta, chatB);

    await engineA.sync();
    const pending = await engineB.sync();
    assert.equal(pending.pendingReview, 1);
    assert.equal(pending.conflictCopies.length, 0);
    assert.equal(devB.items.size, 1);
    const preview = await engineB.sync({ dryRun: true });
    assert.equal(defaultChoice(preview.actions[0]), 'skip');
    const rB = await engineB.sync({ decisions: [{ ...preview.actions[0], choice: 'both' }] });

    assert.equal(rB.conflictCount, 1);
    assert.equal(rB.conflictCopies.length, 1);
    assert.equal(devB.items.get(chatKey)?.content, chatB);
    const conflictKey = Array.from(devB.items.keys()).find((k) => k.includes('[conflict-'));
    assert.ok(conflictKey, 'Expected a conflict copy in Device B');
    assert.equal(devB.items.get(conflictKey)?.content, chatA);

    // Old copies must not automatically propagate to a second device.
    assert.equal((await engineA.sync()).pendingReview, 1);
    assert.equal(devA.items.has(conflictKey), false);
    const copy = (await engineA.sync({ dryRun: true })).actions.find(a => a.key === conflictKey);
    assert.equal(copy.copy, true);
    assert.equal(defaultChoice(copy), 'skip');
    const rA2 = await engineA.sync({ decisions: [{ ...copy, choice: 'remote' }] });
    assert.ok(rA2.downloadedCount >= 1);
    assert.ok(devA.items.has(conflictKey), 'Device A should also receive the conflict copy');
});

test('safe delete prevents silent remote deletion and missing characters are reported', async () => {
    const dav = createMockDavServer();
    const devA = createMockDevice('A', ['Alice', 'Bob']);
    const devB = createMockDevice('B', ['Alice']); // Bob is missing on Device B!

    const aliceMeta = { characterDir: 'Alice', avatarUrl: 'Alice.png', chName: 'Alice', chatName: 'c1' };
    const bobMeta = { characterDir: 'Bob', avatarUrl: 'Bob.png', chName: 'Bob', chatName: 'b1' };
    const aliceKey = devA.setItem(ENTITY_TYPES.CHAT, aliceMeta, '{"mes":"hi"}\n');
    devA.setItem(ENTITY_TYPES.CHAT, bobMeta, '{"mes":"bob hi"}\n');

    const engineA = new SyncEngine({ webdav: dav.createClient(), localAdapter: devA.localAdapter, stateStore: devA.stateStore, options: { deviceId: 'A', safeDelete: true } });
    const engineB = new SyncEngine({ webdav: dav.createClient(), localAdapter: devB.localAdapter, stateStore: devB.stateStore, options: { deviceId: 'B', safeDelete: true } });

    await engineA.sync();
    const rB = await engineB.sync();

    assert.deepEqual(rB.missingCharacters, ['Bob']);
    assert.ok(devB.items.has(aliceKey));
    assert.equal(rB.downloadedCount, 1);

    // Delete Alice locally on A -> safeDelete skips erasing remote
    devA.items.delete(aliceKey);
    const rA2 = await engineA.sync();
    assert.equal(rA2.noticesSent, 1);
    assert.equal(rA2.counts.deleteRemote, 0);
    const rB2 = await engineB.sync();
    assert.equal(rB2.pendingReview, 1);
    assert.ok(devB.items.has(aliceKey), 'Alice chat should still exist on B under safeDelete');
});

async function deletionFixture() {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    const b = cleanupDevice(dav, 'B');
    const c = cleanupDevice(dav, 'C');
    const key = a.add('story', ['hi', 'go']);
    await a.engine.sync();
    await b.engine.sync();
    await c.engine.sync();
    a.items.delete(key);
    const preview = await a.engine.sync({ dryRun: true });
    assert.equal(defaultChoice(preview.actions[0]), 'notify');
    assert.equal((await a.engine.sync({ pullOnly: true })).noticesSent, 0);
    assert.equal((await a.engine.sync()).noticesSent, 1);
    const [request] = (await b.engine.sync({ dryRun: true })).actions;
    assert.equal(request.notice.device, 'A');
    assert.equal(defaultChoice(request), 'skip');
    assert.deepEqual(request.choices, ['continue', 'private', 'follow']);
    const answer = (device, choice) => device.engine.sync({ decisions: [{
        ...request, noticeId: request.notice.id, choice,
    }] });
    return { a, b, c, dav, key, answer };
}

test('B continues, C stays private, A ignores new progress until restored', async () => {
    const { a, b, c, key, answer } = await deletionFixture();
    assert.equal((await b.engine.sync({ pullOnly: true })).pendingReview, 1);
    await answer(b, 'continue');
    await answer(c, 'private');
    c.add('story', ['hi', 'go', 'private turn']);
    assert.equal((await c.engine.sync()).uploadedCount, 0);
    b.add('story', ['hi', 'go', 'public turn']);
    assert.equal((await b.engine.sync()).uploadedCount, 1);
    assert.equal((await c.engine.sync({ dryRun: true })).actions.length, 0);
    assert.match(c.items.get(key).content, /private turn/);
    await a.stateStore.removeMany([key]);
    assert.equal((await a.engine.sync()).downloadedCount, 0);
    assert.ok(!a.items.has(key));
    const { rows } = await a.engine.ignoredChats();
    assert.equal(rows[0].mode, 'origin');
    assert.equal((await b.engine.ignoredChats()).rows.length, 0);
    await a.engine.ignoredChats(rows);
    assert.equal((await a.engine.sync()).downloadedCount, 1);
    assert.match(a.items.get(key).content, /public turn/);
    const privateRows = (await c.engine.ignoredChats()).rows;
    assert.equal(privateRows[0].mode, 'private');
    await c.engine.ignoredChats(privateRows);
    assert.equal((await c.engine.sync({ dryRun: true })).actions[0].action, 'conflict');
});

test('follow deletes only B and restores from cloud without publishing a new deletion', async () => {
    const { a, b, c, key, answer } = await deletionFixture();
    assert.equal((await answer(b, 'follow')).noticesHandled, 1);
    assert.ok(!b.items.has(key));
    assert.equal((await b.engine.sync()).downloadedCount, 0);
    assert.equal((await c.engine.sync()).pendingReview, 1);
    assert.ok(c.items.has(key));
    const { rows } = await b.engine.ignoredChats();
    assert.equal(rows[0].mode, 'follow');
    await b.engine.ignoredChats(rows);
    await assert.rejects(b.engine.ignoredChats(rows), /已变化/);
    assert.equal((await b.engine.sync()).downloadedCount, 1);
    assert.equal((await a.engine.sync()).downloadedCount, 0);
});

test('restoring from another transport invalidates an old baseline for the same device', async () => {
    const { a, dav, key } = await deletionFixture();
    const browser = cleanupDevice(dav, 'A');
    await browser.engine.ignoredChats((await browser.engine.ignoredChats()).rows);
    const pulled = await a.engine.sync();
    assert.equal(pulled.downloadedCount, 1);
    assert.equal(pulled.noticesSent, 0);
    a.items.delete(key);
    assert.equal((await a.engine.sync()).noticesSent, 1);
});

test('group chat deletion is advisory even with legacy safe deletion switched off', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    const b = cleanupDevice(dav, 'B');
    a.engine.options.safeDelete = false;
    b.engine.options.safeDelete = false;
    const key = a.setItem(ENTITY_TYPES.GROUP_CHAT, { chatId: 'group-log' }, '{"mes":"test"}');
    await a.engine.sync();
    await b.engine.sync();
    a.items.delete(key);
    const [deletion] = (await a.engine.sync({ dryRun: true })).actions;
    await a.engine.sync({ decisions: [{ ...deletion, choice: 'notify' }] });
    assert.equal((await b.engine.sync()).pendingReview, 1);
    assert.ok(b.items.has(key));
    assert.equal((await a.engine.ignoredChats()).rows[0].key, key);
});

test('stale or uncommitted follow decisions never delete the local file', async () => {
    const { b, c, dav, key, answer } = await deletionFixture();
    b.add('story', ['hi', 'go', 'changed']);
    await assert.rejects(answer(b, 'follow'), /重新比对/);
    dav.setFailPutAfter(0);
    await assert.rejects(answer(c, 'follow'));
    assert.ok(c.items.has(key));
    assert.ok(b.items.has(key));
});

test('new remote progress cannot undo local deletion, and later notifications respect previous ignores', async () => {
    const { a, b, c, key, answer } = await deletionFixture();
    await answer(c, 'continue');
    await answer(b, 'continue');
    b.items.delete(key);
    c.add('story', ['hi', 'go', 'later']);
    await c.engine.sync();
    assert.equal((await b.engine.sync()).noticesSent, 1);
    assert.equal((await a.engine.sync({ dryRun: true })).actions.length, 0);
    const [next] = (await c.engine.sync({ dryRun: true })).actions;
    assert.equal(next.notice.device, 'B');
    assert.equal((await a.engine.ignoredChats()).rows.length, 1);
});

test('mid-sync 503 rate limit saves checkpoint and resumes without re-uploading completed blobs', async () => {
    const dav = createMockDavServer();
    const devA = createMockDevice('A', ['Alice']);
    for (let i = 1; i <= 5; i++) {
        devA.setItem(ENTITY_TYPES.CHAT, { characterDir: 'Alice', avatarUrl: 'Alice.png', chName: 'Alice', chatName: `c${i}` }, `{"mes":"chat ${i}"}\n`);
    }

    // Fail after 3 PUTs (2 blobs + 1 checkpoint manifest uploaded, 3rd blob hits 503)
    dav.setFailPutAfter(3);

    const engineA = new SyncEngine({
        webdav: dav.createClient(),
        localAdapter: devA.localAdapter,
        stateStore: devA.stateStore,
        options: { deviceId: 'A', checkpointEvery: 2 },
    });

    const partial = await engineA.sync();
    assert.equal(partial.partial, true);
    assert.equal(partial.rateLimited, true);
    assert.equal(partial.uploadedCount, 2);
    assert.equal(partial.remainingCount, 3);

    // Now lift rate limit and resume
    dav.setFailPutAfter(Infinity);
    dav.resetLog();
    const resumed = await engineA.sync();
    assert.equal(resumed.partial, false);
    assert.equal(resumed.rateLimited, false);
    assert.equal(resumed.uploadedCount, 3, 'Should upload ONLY the 3 remaining chats');
    assert.equal(dav.log.filter((l) => l.method === 'PUT' && l.path.startsWith('blobs/')).length, 3);
});

test('character card sync is disabled by default and syncs PNG bytes losslessly when enabled', async () => {
    const dav = createMockDavServer();
    const devA = createMockDevice('A', ['艾莉丝']);
    const devB = createMockDevice('B', []); // Brand-new device with NO character cards!

    const pngA = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x01, 0x02]);
    const pngB = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xaa, 0xbb, 0xcc, 0x00, 0x99]);
    const charMeta = { avatar: '艾莉丝.png', characterDir: '艾莉丝', name: '艾莉丝' };
    const chatMeta = { characterDir: '艾莉丝', avatarUrl: '艾莉丝.png', chName: '艾莉丝', chatName: 'c1' };

    const charKey = devA.setItem(ENTITY_TYPES.CHARACTER, charMeta, /** @type {any} */ (pngA));
    const chatKey = devA.setItem(ENTITY_TYPES.CHAT, chatMeta, '{"mes":"hello alice"}\n');

    // Default: includeCharacters is false -> only chat uploads
    const defaultEngineA = new SyncEngine({
        webdav: dav.createClient(),
        localAdapter: devA.localAdapter,
        stateStore: devA.stateStore,
        options: { deviceId: 'A' },
    });
    const rDefault = await defaultEngineA.sync();
    assert.equal(rDefault.uploadedCount, 1);
    assert.equal(Array.from(dav.files.keys()).some((p) => p.endsWith('.png')), false);

    // Enable includeCharacters on both devices -> uploads raw .png and pulls card + chat in ONE pass!
    const charEngineA = new SyncEngine({
        webdav: dav.createClient(),
        localAdapter: devA.localAdapter,
        stateStore: devA.stateStore,
        options: { deviceId: 'A', includeCharacters: true },
    });
    const charEngineB = new SyncEngine({
        webdav: dav.createClient(),
        localAdapter: devB.localAdapter,
        stateStore: devB.stateStore,
        options: { deviceId: 'B', includeCharacters: true },
    });

    const rA = await charEngineA.sync();
    assert.equal(rA.uploadedCount, 1);
    const pngBlobPath = Array.from(dav.files.keys()).find((p) => p.endsWith('.png'));
    assert.ok(pngBlobPath, 'Character card should be stored as raw .png without gzip');
    assert.deepEqual(dav.files.get(pngBlobPath), pngA);

    const rB = await charEngineB.sync();
    assert.deepEqual(rB.missingCharacters, []);
    assert.equal(rB.downloadedCount, 2, 'Should pull BOTH character card and its solo chat in one pass');
    assert.deepEqual(devB.items.get(charKey)?.content, pngA);
    assert.equal(devB.items.get(chatKey)?.content, '{"mes":"hello alice"}\n');

    // Conflict on character card preserves .png extension on conflict copy
    const pngA2 = new Uint8Array([...pngA, 0x77]);
    devA.setItem(ENTITY_TYPES.CHARACTER, charMeta, /** @type {any} */ (pngA2));
    devB.setItem(ENTITY_TYPES.CHARACTER, charMeta, /** @type {any} */ (pngB));
    await charEngineA.sync();
    const preview = await charEngineB.sync({ dryRun: true });
    const rConflict = await charEngineB.sync({ decisions: [{ ...preview.actions[0], choice: 'both' }] });
    assert.equal(rConflict.conflictCount, 1);
    const conflictCharKey = Array.from(devB.items.keys()).find((k) => k.startsWith('character::') && k.includes('[conflict-'));
    assert.ok(conflictCharKey, 'Expected character conflict copy');
    assert.ok(conflictCharKey.endsWith('.png'), `Expected .png extension preserved, got ${conflictCharKey}`);
    assert.deepEqual(devB.items.get(conflictCharKey)?.content, pngA2);
    assert.deepEqual(devB.items.get(charKey)?.content, pngB);
});

for (const choice of ['local', 'remote']) {
    test(`review: keep ${choice} without creating a copy; leave unrelated changes untouched`, async () => {
        const dav = createMockDavServer();
        const a = createMockDevice('A');
        const b = createMockDevice('B');
        const make = dev => new SyncEngine({ ...dev, webdav: dav.createClient(), options: { deviceId: dev.deviceId } });
        const first = make(a);
        const second = make(b);
        const meta = { characterDir: 'Alice', chatName: 'story' };
        const remote = serializeJsonl([{ mes: 'first' }, { mes: 'on A' }]);
        const local = serializeJsonl([{ mes: 'on B' }]);
        const key = a.setItem(ENTITY_TYPES.CHAT, meta, remote);
        await first.sync();
        b.setItem(ENTITY_TYPES.CHAT, meta, local);
        b.setItem(ENTITY_TYPES.CHAT, { ...meta, chatName: 'unrelated' }, local);
        dav.resetLog();
        const preview = await second.sync({ dryRun: true });
        assert.ok(dav.log.every(entry => entry.method === 'GET'));
        const row = preview.actions.find(item => item.key === key);
        assert.equal(row.local.messages, 1);
        assert.equal(row.remote.messages, 2);
        assert.equal(row.local.excerpt, undefined);
        const detail = await second.sync({ dryRun: true, inspect: true, filterKeys: [key] });
        assert.equal(detail.actions[0].local.excerpt, 'on B');
        assert.equal(detail.actions[0].remote.excerpt, 'on A');
        const done = await second.sync({ decisions: [{ ...row, choice }] });
        assert.deepEqual(done.errors, []);
        assert.equal(done.conflictCopies.length, 0);
        assert.equal(b.items.size, 2);
        assert.equal((await second.sync({ dryRun: true })).actions.length, 1);
        await first.sync();
        assert.equal(a.items.size, 1);
        for (const dev of [a, b]) assert.equal(dev.items.get(key).content, choice === 'local' ? local : remote);
    });
}

test('review rejects stale choices before applying other selections and releases the lock', async () => {
    const dav = createMockDavServer();
    const dev = createMockDevice('A');
    const engine = new SyncEngine({ ...dev, webdav: dav.createClient() });
    for (const chatId of ['1', '2']) dev.setItem(ENTITY_TYPES.GROUP_CHAT, { chatId }, '{"mes":"start"}');
    const { actions } = await engine.sync({ dryRun: true });
    dev.setItem(ENTITY_TYPES.GROUP_CHAT, { chatId: '2' }, '{"mes":"later"}');
    await assert.rejects(engine.sync({ decisions: actions.map(item => ({ ...item, choice: 'local' })) }), /重新比对/);
    assert.equal(dav.files.size, 0);
    assert.equal((await engine.sync({ decisions: [] })).uploadedCount, 0);
});

test('review never overwrites a newer remote chat that arrived during selection', async () => {
    const dav = createMockDavServer();
    const a = createMockDevice('A');
    const b = createMockDevice('B');
    const first = new SyncEngine({ ...a, webdav: dav.createClient() });
    const second = new SyncEngine({ ...b, webdav: dav.createClient() });
    const meta = { characterDir: 'Alice', chatName: 'one' };
    a.setItem(ENTITY_TYPES.CHAT, meta, '{"mes":"A"}');
    await first.sync();
    const key = b.setItem(ENTITY_TYPES.CHAT, meta, '{"mes":"B"}');
    const { actions } = await second.sync({ dryRun: true });
    a.setItem(ENTITY_TYPES.CHAT, meta, '{"mes":"A2"}');
    await first.sync();
    dav.resetLog();
    await assert.rejects(second.sync({ decisions: [{ ...actions[0], choice: 'local' }] }), /重新比对/);
    assert.equal(dav.log.some(entry => entry.method === 'PUT' && entry.path !== '.sync.lock'), false);
    assert.equal(b.items.get(key).content, '{"mes":"B"}');
    const updated = await second.sync({ dryRun: true, inspect: true, filterKeys: [key] });
    assert.equal(updated.actions[0].remote.excerpt, 'A2');
});

test('emits single planned event with total count and tracks HTTP traffic across devices', async () => {
    const dav = createMockDavServer();
    const devA = createMockDevice('A', ['Alice']);
    const devB = createMockDevice('B', ['Alice']);
    devA.setItem(ENTITY_TYPES.CHAT, { characterDir: 'Alice', avatarUrl: 'Alice.png', chName: 'Alice', chatName: 'c1' }, '{"mes":"one"}\n');
    devA.setItem(ENTITY_TYPES.CHAT, { characterDir: 'Alice', avatarUrl: 'Alice.png', chName: 'Alice', chatName: 'c2' }, '{"mes":"two"}\n');

    /** @type {any[]} */
    const events = [];
    const engineA = new SyncEngine({
        webdav: dav.createClient(),
        localAdapter: devA.localAdapter,
        stateStore: devA.stateStore,
        options: {
            deviceId: 'A',
            trafficState: {
                cycleKey: '2026-12-01',
                resetDay: 1,
                uploadLimitBytes: 1024 * 1024 * 1024,
                downloadLimitBytes: 3 * 1024 * 1024 * 1024,
                uploadedBytes: 0,
                downloadedBytes: 0,
                updatedAt: new Date().toISOString(),
                calibratedAt: '',
            },
            onProgress: (evt) => events.push(evt),
        },
    });

    const rA = await engineA.sync();
    const plannedEvents = events.filter((e) => e.phase === 'planned');
    assert.equal(plannedEvents.length, 1);
    assert.equal(plannedEvents[0].total, 2);
    assert.ok(rA.trafficUploadedBytes > 0);
    assert.ok(rA.traffic);
    assert.equal(rA.traffic.uploadedBytes, rA.trafficUploadedBytes);

    // Device B reads manifest and receives synced traffic stats from A + its own download delta
    const engineB = new SyncEngine({
        webdav: dav.createClient(),
        localAdapter: devB.localAdapter,
        stateStore: devB.stateStore,
        options: {
            deviceId: 'B',
            trafficState: rA.traffic,
        },
    });
    const rB = await engineB.sync();
    assert.ok(rB.trafficDownloadedBytes > 0);
    assert.ok(rB.traffic);
    assert.ok(rB.traffic.downloadedBytes >= rB.trafficDownloadedBytes);
});

test('cleanup keeps same-name local revision intact if cloud manifest commit fails', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    const b = cleanupDevice(dav, 'B');
    const key = a.add('story', ['hello', 'go']);
    await a.engine.sync();
    b.add('story', ['hello', 'go', 'local-only continuation']);
    const before = b.items.get(key).content;
    const cloudBefore = new Map(dav.files);
    const { groups: [group] } = await b.engine.cleanupChats();
    const plan = keepVersion(group, group.versions.find(v => v.remote && !v.local));
    dav.resetLog();
    dav.setFailPutAfter(0);
    await assert.rejects(b.engine.cleanupChats(plan), /未改动本地聊天/);
    assert.deepEqual(dav.files, cloudBefore);
    assert.equal(dav.files.has('.sync.lock'), false);
    assert.equal(dav.log.filter(r => r.method === 'DELETE' && r.path !== '.sync.lock').length, 0);
    assert.equal(b.items.get(key).content, before);
    assert.equal(b.items.size, 1);
    dav.setFailPutAfter(Infinity);
    const result = await b.engine.cleanupChats(plan);
    assert.deepEqual(result.errors, []);
    assert.equal(b.items.get(key).content, a.items.get(key).content);
    assert.equal(b.items.size, 1, 'successful cleanup removes the temporary recovery copy');
    assert.equal((await b.engine.sync({ dryRun: true })).actions.length, 0);
});

test('cleanup refuses same-name local revision changed since preview', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    const b = cleanupDevice(dav, 'B');
    const key = a.add('story', ['hello', 'go']);
    await a.engine.sync();
    b.add('story', ['hello', 'go', 'local-only continuation']);
    const { groups: [group] } = await b.engine.cleanupChats();
    const plan = keepVersion(group, group.versions.find(v => v.remote && !v.local));
    b.add('story', ['hello', 'go', 'local-only continuation', 'new local turn']);
    const before = b.items.get(key).content;
    await assert.rejects(b.engine.cleanupChats(plan), /重新扫描/);
    assert.equal(b.items.get(key).content, before);
    assert.equal(dav.files.has('.sync.lock'), false);
});

test('cleanup never touches local chats when manifest readback fails after a successful PUT', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    const b = cleanupDevice(dav, 'B');
    const key = a.add('story', ['hello', 'go']);
    const retired = a.add('early', ['hello', 'go']);
    await a.engine.sync();
    b.add('story', ['hello', 'go', 'local turn']);
    b.add('early', ['hello', 'go']);
    const before = new Map(b.items);
    const { groups: [group] } = await b.engine.cleanupChats();
    const plan = keepVersion(group, group.versions.find(v => v.key === key && v.remote && !v.local));
    const originalGet = b.engine.webdav.getBytes.bind(b.engine.webdav);
    const originalPut = b.engine.webdav.putBytes.bind(b.engine.webdav);
    let committed = false;
    b.engine.webdav.putBytes = async (path, bytes) => {
        await originalPut(path, bytes);
        if (path === MANIFEST_FILE) committed = true;
    };
    b.engine.webdav.getBytes = async path => {
        if (path === MANIFEST_FILE && committed) throw new Error('lost manifest readback');
        return originalGet(path);
    };
    dav.resetLog();
    await assert.rejects(b.engine.cleanupChats(plan), /提交状态未确认/);
    assert.equal(committed, true);
    assert.deepEqual(b.items, before);
    assert.ok(b.items.has(retired));
    assert.ok(dav.log.every(r => r.method !== 'DELETE' || r.path === '.sync.lock'));
    assert.equal(dav.files.has('.sync.lock'), false);
    b.engine.webdav.getBytes = originalGet;
    const review = await b.engine.sync({ dryRun: true });
    assert.equal(review.actions.find(v => v.key === key)?.action, 'conflict');
});

test('cleanup rechecks local changes made during manifest commit, including a new same-name chat', async () => {
    for (const preexisting of [true, false]) {
        const dav = createMockDavServer();
        const a = cleanupDevice(dav, 'A');
        const b = cleanupDevice(dav, 'B');
        const key = a.add('story', ['hello', 'go']);
        await a.engine.sync();
        b.add('earlier', ['hello', 'go']);
        if (preexisting) b.add('story', ['hello', 'go', 'old local']);
        const { groups: [group] } = await b.engine.cleanupChats();
        const plan = keepVersion(group, group.versions.find(v => v.key === key && v.remote && !v.local));
        let edited;
        const put = b.engine.webdav.putBytes.bind(b.engine.webdav);
        b.engine.webdav.putBytes = async (path, bytes) => {
            await put(path, bytes);
            if (path === MANIFEST_FILE) {
                b.add('story', ['hello', 'go', 'new local edit']);
                edited = b.items.get(key).content;
            }
        };
        dav.resetLog();
        await assert.rejects(b.engine.cleanupChats(plan), /本地清理中止/);
        assert.equal(b.items.get(key).content, edited);
        assert.equal(b.items.size, 2);
        assert.ok(dav.log.every(r => r.method !== 'DELETE' || r.path === '.sync.lock'));
        assert.equal(dav.files.has('.sync.lock'), false);
    }
});

test('cleanup retains a verified recovery chat if local overwrite saved but its response failed', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    const b = cleanupDevice(dav, 'B');
    const key = a.add('story', ['hello', 'go']);
    a.add('early', ['hello', 'go']);
    await a.engine.sync();
    b.add('story', ['hello', 'go', 'local-only continuation']);
    const before = b.items.get(key).content;
    const { groups: [group] } = await b.engine.cleanupChats();
    const plan = keepVersion(group, group.versions.find(v => v.key === key && v.remote && !v.local));
    const write = b.localAdapter.writeItem.bind(b.localAdapter);
    b.localAdapter.writeItem = async (entry, content) => {
        const result = await write(entry, content);
        if (entry.key === key) throw new Error('lost local save response');
        return result;
    };
    dav.resetLog();
    await assert.rejects(b.engine.cleanupChats(plan), /请检查本地恢复副本.*cleanup-recovery-/);
    assert.equal(b.items.get(key).content, a.items.get(key).content);
    const backups = [...b.items.values()].filter(v => v.meta.chatName.startsWith('cleanup-recovery-'));
    assert.equal(backups.length, 1);
    assert.equal(backups[0].content, before);
    assert.equal([...dav.files.keys()].filter(k => k.startsWith('blobs/')).length, 2);
    assert.ok(dav.log.every(r => r.method !== 'DELETE' || r.path === '.sync.lock'));
    assert.equal(dav.files.has('.sync.lock'), false);
    // The recovery chat is an ordinary local chat, independently discoverable after restart.
    const reopened = new SyncEngine({ ...b, webdav: dav.createClient(), options: { deviceId: 'B' } });
    assert.ok((await reopened.cleanupChats()).groups.some(g => g.versions.some(v => v.name === backups[0].meta.chatName)));
});

test('cleanup aborts without overwriting if writing its recovery copy fails', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    const b = cleanupDevice(dav, 'B');
    const key = a.add('story', ['hello', 'go']);
    await a.engine.sync();
    b.add('story', ['hello', 'go', 'local-only continuation']);
    const before = b.items.get(key).content;
    const { groups: [group] } = await b.engine.cleanupChats();
    b.localAdapter.writeItem = async () => { throw new Error('disk full'); };
    await assert.rejects(b.engine.cleanupChats(keepVersion(group, group.versions.find(v => v.remote && !v.local))), /待核验/);
    assert.equal(b.items.get(key).content, before);
    assert.equal(b.items.size, 1);
    assert.equal(dav.files.has('.sync.lock'), false);
});

test('cleanup keeps all recovery copies and retired blobs when a later group fails', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    const b = cleanupDevice(dav, 'B');
    for (const name of ['one', 'two']) {
        a.add(name, ['hello', name]);
        a.add(name + ' earlier', ['hello', name]);
        b.add(name, ['hello', name, 'local ' + name]);
    }
    await a.engine.sync();
    const before = [...b.items.values()].map(v => v.content).sort();
    const { groups } = await b.engine.cleanupChats();
    assert.equal(groups.length, 2);
    const plan = groups.flatMap(group => keepVersion(group, group.versions.find(v => v.remote && !v.name.endsWith(' earlier'))));
    const failKey = plan[1].keepKey;
    const write = b.localAdapter.writeItem.bind(b.localAdapter);
    b.localAdapter.writeItem = async (entry, content) => {
        if (entry.key === failKey) throw new Error('local write failed');
        return write(entry, content);
    };
    dav.resetLog();
    await assert.rejects(b.engine.cleanupChats(plan), /恢复副本/);
    const backups = [...b.items.values()].filter(v => v.meta.chatName.startsWith('cleanup-recovery-'));
    assert.deepEqual(backups.map(v => v.content).sort(), before);
    assert.equal([...dav.files.keys()].filter(k => k.startsWith('blobs/')).length, 4);
    assert.ok(dav.log.every(r => r.method !== 'DELETE' || r.path === '.sync.lock'));
    assert.equal(dav.files.has('.sync.lock'), false);
});

test('cleanup protects a local edit during recovery copy creation', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    const b = cleanupDevice(dav, 'B');
    const key = a.add('story', ['hello', 'go']);
    await a.engine.sync();
    b.add('story', ['hello', 'go', 'local turn']);
    const { groups: [group] } = await b.engine.cleanupChats();
    const write = b.localAdapter.writeItem.bind(b.localAdapter);
    let edited;
    b.localAdapter.writeItem = async (entry, content) => {
        const result = await write(entry, content);
        if (entry.meta.chatName.startsWith('cleanup-recovery-')) {
            b.add('story', ['hello', 'go', 'local turn', 'new edit']);
            edited = b.items.get(key).content;
        }
        return result;
    };
    await assert.rejects(b.engine.cleanupChats(keepVersion(group, group.versions.find(v => v.remote && !v.local))),
        /本地聊天已变化/);
    assert.equal(b.items.get(key).content, edited);
    assert.equal(dav.files.has('.sync.lock'), false);
});

test('cleanup leaves a recovery copy if baseline persistence fails after replacement', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    const b = cleanupDevice(dav, 'B');
    const key = a.add('story', ['hello', 'go']);
    await a.engine.sync();
    b.add('story', ['hello', 'go', 'local continuation']);
    const before = b.items.get(key).content;
    const { groups: [group] } = await b.engine.cleanupChats();
    b.stateStore.setMany = async () => { throw new Error('state save failed'); };
    await assert.rejects(b.engine.cleanupChats(keepVersion(group, group.versions.find(v => v.remote && !v.local))), /恢复副本/);
    assert.ok([...b.items.values()].some(v => v.meta.chatName.startsWith('cleanup-recovery-') && v.content === before));
    assert.equal(dav.files.has('.sync.lock'), false);
});

test('cleanup reports a log-save failure without reporting a completed replacement as uncommitted', async () => {
    const dav = createMockDavServer();
    const a = cleanupDevice(dav, 'A');
    const b = cleanupDevice(dav, 'B');
    const key = a.add('story', ['hello', 'go']);
    await a.engine.sync();
    b.add('story', ['hello', 'go', 'local continuation']);
    const { groups: [group] } = await b.engine.cleanupChats();
    b.stateStore.appendLog = async () => { throw new Error('log storage failed'); };
    const report = await b.engine.cleanupChats(keepVersion(group, group.versions.find(v => v.remote && !v.local)));
    assert.match(report.errors[0].message, /清理记录保存失败/);
    assert.equal(b.items.get(key).content, a.items.get(key).content);
    assert.equal(b.items.size, 1);
    assert.equal(dav.files.has('.sync.lock'), false);
});
