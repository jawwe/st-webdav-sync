/**
 * Cross-runtime Gzip compression helper (RFC 1952 standard .gz).
 * Prefers Web CompressionStream / DecompressionStream; falls back to node:zlib.
 */

import { toUint8Array } from './hash.js';

const textDecoder = new TextDecoder();

/** @type {Promise<typeof import('node:zlib')> | null} */
let nodeZlibPromise = null;

/**
 * Dynamically load node:zlib only in Node.js environments lacking Web Streams.
 * @returns {Promise<typeof import('node:zlib')>}
 */
function loadNodeZlib() {
    if (!nodeZlibPromise) {
        const modName = 'node:zlib';
        nodeZlibPromise = import(/* @vite-ignore */ modName);
    }
    return nodeZlibPromise;
}

/**
 * Pipe bytes through a Web TransformStream without deadlocking large payloads.
 * @param {Uint8Array} bytes
 * @param {CompressionStream | DecompressionStream} stream
 * @returns {Promise<Uint8Array>}
 */
async function transformWithStream(bytes, stream) {
    const writer = stream.writable.getWriter();
    const readPromise = new Response(stream.readable).arrayBuffer();
    const chunk = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? bytes
        : bytes.slice();
    const writePromise = (async () => {
        await writer.write(chunk);
        await writer.close();
    })();
    const [arrayBuffer] = await Promise.all([readPromise, writePromise]);
    return new Uint8Array(arrayBuffer);
}

/**
 * Compress bytes or UTF-8 string into standard Gzip bytes.
 * @param {string | Uint8Array} input
 * @returns {Promise<Uint8Array>}
 */
export async function gzipBytes(input) {
    const bytes = toUint8Array(input);
    if (typeof CompressionStream === 'function') {
        return transformWithStream(bytes, new CompressionStream('gzip'));
    }
    const zlib = await loadNodeZlib();
    const out = zlib.gzipSync(bytes, { level: 6 });
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/**
 * Decompress standard Gzip bytes into raw bytes.
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array>}
 */
export async function gunzipBytes(bytes) {
    if (typeof DecompressionStream === 'function') {
        return transformWithStream(bytes, new DecompressionStream('gzip'));
    }
    const zlib = await loadNodeZlib();
    const out = zlib.gunzipSync(bytes);
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/**
 * Compress UTF-8 text into standard Gzip bytes.
 * @param {string} text
 * @returns {Promise<Uint8Array>}
 */
export async function gzipText(text) {
    return gzipBytes(toUint8Array(text));
}

/**
 * Decompress standard Gzip bytes into UTF-8 text.
 * @param {Uint8Array} bytes
 * @returns {Promise<string>}
 */
export async function gunzipText(bytes) {
    const raw = await gunzipBytes(bytes);
    return textDecoder.decode(raw);
}
