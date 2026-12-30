import test from 'node:test';
import assert from 'node:assert/strict';
import { WebDavClient, WebDavRateLimitError, resolveTransportUrl } from '../core/webdav.js';

test('resolveTransportUrl handles direct, st-proxy, and custom-proxy modes', () => {
    const target = 'https://dav.jianguoyun.com/dav/st-sync/manifest.json.gz';
    assert.equal(resolveTransportUrl(target, 'direct'), target);
    assert.equal(resolveTransportUrl(target, 'st-proxy'), `/proxy/${encodeURIComponent(target)}`);
    assert.equal(
        resolveTransportUrl(target, 'custom-proxy', 'https://proxy.example.com/?url='),
        `https://proxy.example.com/?url=${encodeURIComponent(target)}`
    );
    assert.equal(
        resolveTransportUrl(target, 'custom-proxy', 'https://proxy.example.com/fetch?target={url}&k=1'),
        `https://proxy.example.com/fetch?target=${encodeURIComponent(target)}&k=1`
    );
});

test('WebDavClient returns null on 404 and sends application/octet-stream without Content-Encoding', async () => {
    /** @type {Array<{ url: string, init: any }>} */
    const calls = [];
    const client = new WebDavClient({
        baseUrl: 'https://dav.example.com/st-sync',
        username: 'u@example.com',
        password: 'app-password',
        proxyMode: 'st-proxy',
        minIntervalMs: 0,
        getExtraHeaders: () => ({ 'X-CSRF-Token': 'csrf-123', 'Content-Type': 'application/json' }),
        fetchImpl: async (url, init) => {
            calls.push({ url: String(url), init });
            if (init.method === 'GET') return new Response('', { status: 404 });
            if (init.method === 'PUT') return new Response('', { status: 201 });
            return new Response('', { status: 204 });
        },
    });

    assert.equal(await client.getBytes('manifest.json.gz'), null);
    await client.putBytes('blobs/a.gz', new Uint8Array([1, 2, 3]));

    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, `/proxy/${encodeURIComponent('https://dav.example.com/st-sync/manifest.json.gz')}`);
    assert.equal(calls[0].init.headers['X-CSRF-Token'], 'csrf-123');
    assert.equal(calls[0].init.headers['Content-Type'], undefined);
    assert.match(calls[0].init.headers['Authorization'], /^Basic /);

    assert.equal(calls[1].init.headers['Content-Type'], 'application/octet-stream');
    assert.equal(calls[1].init.headers['Content-Encoding'], undefined);
});

test('WebDavClient recovers from 409 Conflict by issuing MKCOL then retrying PUT', async () => {
    const methods = [];
    let putAttempts = 0;
    const client = new WebDavClient({
        baseUrl: 'https://dav.example.com/st-sync/',
        minIntervalMs: 0,
        fetchImpl: async (url, init) => {
            methods.push(`${init.method} ${url}`);
            if (init.method === 'PUT') {
                putAttempts++;
                return new Response('', { status: putAttempts === 1 ? 409 : 201 });
            }
            if (init.method === 'MKCOL') {
                return new Response('', { status: 201 });
            }
            return new Response('', { status: 200 });
        },
    });

    await client.putBytes('blobs/item.gz', new Uint8Array([0x1f, 0x8b]));
    assert.equal(putAttempts, 2);
    assert.ok(methods.some((m) => m.startsWith('MKCOL ')));
});

test('WebDavClient retries 503 and throws WebDavRateLimitError when BlockedTemporarily persists', async () => {
    let attempts = 0;
    const client = new WebDavClient({
        baseUrl: 'https://dav.example.com/st-sync/',
        minIntervalMs: 0,
        maxRetries: 2,
        retryBaseMs: 50,
        fetchImpl: async () => {
            attempts++;
            return new Response('<s:exception>BlockedTemporarily</s:exception>', { status: 503 });
        },
    });

    await assert.rejects(() => client.getBytes('manifest.json.gz'), (err) => {
        assert.ok(err instanceof WebDavRateLimitError);
        assert.equal(err.status, 503);
        return true;
    });
    assert.equal(attempts, 3);
});

test('WebDavClient enforces pacing interval between sequential requests', async () => {
    const timestamps = [];
    const client = new WebDavClient({
        baseUrl: 'https://dav.example.com/st-sync/',
        minIntervalMs: 40,
        fetchImpl: async () => {
            timestamps.push(Date.now());
            return new Response('', { status: 404 });
        },
    });

    await Promise.all([
        client.getBytes('a'),
        client.getBytes('b'),
        client.getBytes('c'),
    ]);

    assert.equal(timestamps.length, 3);
    assert.ok(timestamps[1] - timestamps[0] >= 30);
    assert.ok(timestamps[2] - timestamps[1] >= 30);
});
