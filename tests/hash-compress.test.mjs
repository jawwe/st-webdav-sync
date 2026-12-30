import test from 'node:test';
import assert from 'node:assert/strict';
import { pureSha256Hex, sha256Hex } from '../core/hash.js';
import { gunzipText, gzipText } from '../core/compress.js';
import {
    countJsonlMessages,
    makeBlobPath,
    makeConflictName,
    makeLogicalKey,
    parseJsonl,
    serializeJsonl,
    ENTITY_TYPES,
} from '../core/protocol.js';

test('pureSha256Hex matches crypto.subtle sha256Hex on diverse inputs', async () => {
    const samples = [
        '',
        'abc',
        'hello world',
        '你好，SillyTavern！🎭🍷',
        'A'.repeat(64),
        'B'.repeat(55),
        'C'.repeat(56),
        'D'.repeat(57),
        'E'.repeat(10000),
        JSON.stringify({ mes: '长对话内容测试'.repeat(300) }),
    ];

    for (const s of samples) {
        const expected = await sha256Hex(s);
        const actual = pureSha256Hex(s);
        assert.equal(actual, expected, `SHA-256 mismatch for input length ${s.length}`);
    }

    // Known NIST test vector for "abc"
    assert.equal(
        pureSha256Hex('abc'),
        'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
});

test('gzipText and gunzipText roundtrip with strong compression ratio on JSONL', async () => {
    const header = {
        user_name: 'User',
        character_name: '艾莉丝',
        create_date: '2026-12-30',
        chat_metadata: { world_info: '魔法学院', variables: { affection: 75 } },
    };
    const records = [header];
    for (let i = 0; i < 80; i++) {
        records.push({
            name: i % 2 === 0 ? 'User' : '艾莉丝',
            is_user: i % 2 === 0,
            is_system: false,
            send_date: `2026-12-30T10:${String(i % 60).padStart(2, '0')}:00.000Z`,
            mes: `第 ${i} 轮对话：今天天气不错，我们在学院图书馆里继续查阅关于古代星辰魔法的典籍。`,
            swipes: [`第 ${i} 轮对话：今天天气不错，我们在学院图书馆里继续查阅关于古代星辰魔法的典籍。`],
            swipe_id: 0,
            extra: { reasoning: '思考中... 保持角色设定和温柔语气。' },
        });
    }

    const jsonl = serializeJsonl(records);
    const rawLen = Buffer.byteLength(jsonl, 'utf8');
    const gz = await gzipText(jsonl);

    // Check RFC 1952 magic bytes (0x1f 0x8b)
    assert.equal(gz[0], 0x1f);
    assert.equal(gz[1], 0x8b);
    assert.ok(gz.byteLength < rawLen * 0.35, `Expected strong compression, got ${gz.byteLength} / ${rawLen}`);

    const decoded = await gunzipText(gz);
    assert.equal(decoded, jsonl);
    assert.deepEqual(parseJsonl(decoded), records);
    assert.equal(countJsonlMessages(decoded), 80);
});

test('protocol helpers produce flat ASCII blob paths and safe conflict names', async () => {
    const key = makeLogicalKey(ENTITY_TYPES.CHAT, { characterDir: '艾莉丝', chatName: '第一幕：星光' });
    assert.equal(key, 'chat::艾莉丝::第一幕：星光');
    const hash = await sha256Hex(key);
    const blobPath = makeBlobPath(ENTITY_TYPES.CHAT, { characterDir: '艾莉丝', chatName: '第一幕：星光' }, hash);
    assert.match(blobPath, /^blobs\/c_[a-zA-Z0-9_-]+_[0-9a-f]{16}\.jsonl\.gz$/);

    const conflict = makeConflictName('第一幕：星光', new Date(2026, 11, 30, 5, 12, 3));
    assert.equal(conflict, '第一幕：星光 [conflict-20261230-051203]');
});
