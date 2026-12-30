/**
 * Lightweight zero-PROPFIND WebDAV client with Jianguoyun rate-limit pacing,
 * 503/429 exponential backoff retry, and pluggable CORS proxy transport.
 */

import { BLOBS_DIR } from './protocol.js';

export class WebDavError extends Error {
    /**
     * @param {string} message
     * @param {{ status?: number, body?: string, url?: string, method?: string, cause?: any }} [meta]
     */
    constructor(message, meta = {}) {
        super(message);
        this.name = 'WebDavError';
        this.status = meta.status ?? 0;
        this.body = meta.body ?? '';
        this.url = meta.url ?? '';
        this.method = meta.method ?? '';
        if (meta.cause) this.cause = meta.cause;
    }
}

export class WebDavRateLimitError extends WebDavError {
    /**
     * @param {string} message
     * @param {{ status?: number, body?: string, url?: string, method?: string, retryAfterMs?: number }} [meta]
     */
    constructor(message, meta = {}) {
        super(message, meta);
        this.name = 'WebDavRateLimitError';
        this.retryAfterMs = meta.retryAfterMs ?? 0;
    }
}

/**
 * Encode UTF-8 string to Base64 in both browser and Node.js.
 * @param {string} str
 * @returns {string}
 */
function encodeBase64Utf8(str) {
    const bytes = new TextEncoder().encode(str);
    if (typeof btoa === 'function') {
        let bin = '';
        for (let i = 0; i < bytes.length; i++) {
            bin += String.fromCharCode(bytes[i]);
        }
        return btoa(bin);
    }
    return Buffer.from(bytes).toString('base64');
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Normalize a WebDAV base URL to always end with a single trailing slash.
 * @param {string} url
 * @returns {string}
 */
export function normalizeBaseUrl(url) {
    const trimmed = String(url || '').trim();
    if (!trimmed) return '';
    return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

/**
 * Resolve final request URL according to proxyMode.
 * @param {string} targetUrl
 * @param {'direct' | 'st-proxy' | 'custom-proxy'} proxyMode
 * @param {string} [proxyUrl]
 * @returns {string}
 */
export function resolveTransportUrl(targetUrl, proxyMode = 'direct', proxyUrl = '') {
    if (proxyMode === 'st-proxy') {
        return `/proxy/${encodeURIComponent(targetUrl)}`;
    }
    if (proxyMode === 'custom-proxy') {
        const proxy = String(proxyUrl || '').trim();
        if (!proxy) return targetUrl;
        if (proxy.includes('{url}')) {
            return proxy.replace('{url}', encodeURIComponent(targetUrl));
        }
        if (proxy.endsWith('=') || proxy.endsWith('?')) {
            return `${proxy}${encodeURIComponent(targetUrl)}`;
        }
        const normalizedProxy = proxy.endsWith('/') ? proxy : `${proxy}/`;
        return `${normalizedProxy}${encodeURIComponent(targetUrl)}`;
    }
    return targetUrl;
}

/**
 * Parse Retry-After header value into milliseconds.
 * @param {string | null} headerVal
 * @returns {number | null}
 */
function parseRetryAfterMs(headerVal) {
    if (!headerVal) return null;
    const secs = Number(headerVal);
    if (Number.isFinite(secs) && secs >= 0) {
        return Math.round(secs * 1000);
    }
    const dateMs = Date.parse(headerVal);
    if (Number.isFinite(dateMs)) {
        return Math.max(0, dateMs - Date.now());
    }
    return null;
}

/**
 * Extract parent directory relative path (e.g. "blobs/a.gz" -> "blobs").
 * @param {string} relPath
 * @returns {string}
 */
function parentDirOf(relPath) {
    const clean = String(relPath || '').replace(/^\/+/, '').replace(/\/+$/, '');
    const idx = clean.lastIndexOf('/');
    return idx === -1 ? '' : clean.slice(0, idx);
}

export class WebDavClient {
    /**
     * @param {{
     *   baseUrl: string,
     *   username?: string,
     *   password?: string,
     *   proxyMode?: 'direct' | 'st-proxy' | 'custom-proxy',
     *   proxyUrl?: string,
     *   minIntervalMs?: number,
     *   maxRetries?: number,
     *   retryBaseMs?: number,
     *   fetchImpl?: typeof fetch,
     *   getExtraHeaders?: (() => Record<string, string>) | null,
     *   timeoutMs?: number,
     *   onRequest?: ((info: { method: string, relPath: string, status: number, attempt: number }) => void) | null,
     * }} config
     */
    constructor(config) {
        this.baseUrl = normalizeBaseUrl(config.baseUrl);
        this.username = config.username || '';
        this.password = config.password || '';
        this.proxyMode = config.proxyMode || 'direct';
        this.proxyUrl = config.proxyUrl || '';
        this.minIntervalMs = Math.max(0, Number(config.minIntervalMs ?? 260));
        this.maxRetries = Math.max(0, Number(config.maxRetries ?? 4));
        this.retryBaseMs = Math.max(50, Number(config.retryBaseMs ?? 1000));
        this.fetchImpl = config.fetchImpl || globalThis.fetch.bind(globalThis);
        this.getExtraHeaders = config.getExtraHeaders || null;
        this.timeoutMs = Math.max(3000, Number(config.timeoutMs ?? 60000));
        this.onRequest = config.onRequest || null;

        /** @type {Promise<any>} */
        this._queue = Promise.resolve();
        this._lastRequestAt = 0;
        this.requestCount = 0;
        this.bytesUploaded = 0;
        this.bytesDownloaded = 0;
    }

    /**
     * Join relative path safely onto baseUrl.
     * @param {string} relPath
     * @returns {string}
     */
    buildTargetUrl(relPath = '') {
        if (!this.baseUrl) {
            throw new WebDavError('WebDAV base URL is not configured');
        }
        const clean = String(relPath || '').replace(/^\/+/, '');
        if (!clean) return this.baseUrl;
        const encoded = clean
            .split('/')
            .map((seg) => encodeURIComponent(seg))
            .join('/');
        return `${this.baseUrl}${encoded}`;
    }

    /**
     * Build request headers (Basic Auth + optional ST CSRF headers).
     * @param {Record<string, string>} [extra]
     * @returns {Record<string, string>}
     */
    _buildHeaders(extra = {}) {
        /** @type {Record<string, string>} */
        const headers = {};
        if (this.proxyMode === 'st-proxy' && typeof this.getExtraHeaders === 'function') {
            Object.assign(headers, this.getExtraHeaders() || {});
            // Remove Content-Type injected by ST's getRequestHeaders() so each request controls its own.
            delete headers['Content-Type'];
            delete headers['content-type'];
        }
        if (this.username || this.password) {
            headers['Authorization'] = `Basic ${encodeBase64Utf8(`${this.username}:${this.password}`)}`;
        }
        Object.assign(headers, extra);
        return headers;
    }

    /**
     * Serialize requests through a paced queue to avoid bursting Jianguoyun rate limits.
     * @template T
     * @param {() => Promise<T>} fn
     * @returns {Promise<T>}
     */
    _enqueue(fn) {
        const next = this._queue.then(async () => {
            const elapsed = Date.now() - this._lastRequestAt;
            if (this.minIntervalMs > 0 && elapsed < this.minIntervalMs) {
                await sleep(this.minIntervalMs - elapsed);
            }
            try {
                return await fn();
            } finally {
                this._lastRequestAt = Date.now();
            }
        });
        this._queue = next.catch(() => {});
        return next;
    }

    /**
     * Execute an HTTP request with retry/backoff on 429 & 503.
     * @param {string} method
     * @param {string} relPath
     * @param {{ body?: Uint8Array | string | null, headers?: Record<string, string> }} [opts]
     * @returns {Promise<Response>}
     */
    async request(method, relPath, opts = {}) {
        const targetUrl = this.buildTargetUrl(relPath);
        const finalUrl = resolveTransportUrl(targetUrl, this.proxyMode, this.proxyUrl);

        for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
            const response = await this._enqueue(async () => {
                this.requestCount++;
                const controller = typeof AbortController === 'function' ? new AbortController() : null;
                const timer = controller ? setTimeout(() => controller.abort(), this.timeoutMs) : null;
                try {
                    /** @type {RequestInit} */
                    const init = {
                        method,
                        headers: this._buildHeaders(opts.headers),
                        signal: controller?.signal,
                    };
                    if (opts.body !== undefined && opts.body !== null) {
                        // Copy Uint8Array slices to plain ArrayBuffer for fetch compatibility.
                        init.body = opts.body instanceof Uint8Array
                            ? (opts.body.byteOffset === 0 && opts.body.byteLength === opts.body.buffer.byteLength
                                ? /** @type {any} */ (opts.body)
                                : opts.body.slice())
                            : opts.body;
                    }
                    const res = await this.fetchImpl(finalUrl, init);
                    this.onRequest?.({ method, relPath, status: res.status, attempt });
                    return res;
                } catch (err) {
                    const msg = err?.name === 'AbortError'
                        ? `Request timed out after ${this.timeoutMs}ms (${method} ${relPath})`
                        : `Network error (${method} ${relPath}): ${err?.message || err}`;
                    throw new WebDavError(msg, { method, url: finalUrl, cause: err });
                } finally {
                    if (timer) clearTimeout(timer);
                }
            });

            if (response.status === 429 || response.status === 503) {
                const bodyText = await response.text().catch(() => '');
                const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after') ?? null);
                const isBlocked = /BlockedTemporarily|Too many requests/i.test(bodyText);

                if (attempt < this.maxRetries) {
                    const waitMs = retryAfterMs !== null
                        ? Math.min(retryAfterMs, 15000)
                        : this.retryBaseMs * (2 ** attempt);
                    await sleep(waitMs);
                    continue;
                }

                throw new WebDavRateLimitError(
                    isBlocked
                        ? 'WebDAV rate limited (BlockedTemporarily). Please retry later; progress checkpoint has been saved.'
                        : `WebDAV temporarily unavailable (HTTP ${response.status}) after ${attempt + 1} attempts`,
                    { status: response.status, body: bodyText, url: finalUrl, method, retryAfterMs: retryAfterMs ?? 0 }
                );
            }

            return response;
        }

        throw new WebDavError(`Unreachable retry state for ${method} ${relPath}`, { method, url: finalUrl });
    }

    /**
     * Download bytes from WebDAV. Returns null on HTTP 404.
     * @param {string} relPath
     * @returns {Promise<Uint8Array | null>}
     */
    async getBytes(relPath) {
        const res = await this.request('GET', relPath);
        if (res.status === 404) return null;
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            throw new WebDavError(`GET ${relPath} failed with HTTP ${res.status}: ${body.slice(0, 200)}`, {
                status: res.status,
                body,
                method: 'GET',
                url: relPath,
            });
        }
        const buf = await res.arrayBuffer();
        const out = new Uint8Array(buf);
        this.bytesDownloaded += out.byteLength;
        return out;
    }

    /**
     * Create a directory collection (MKCOL). Treats 201 and 405 (already exists) as ok.
     * @param {string} relPath
     * @returns {Promise<{ ok: boolean, status: number, supported: boolean }>}
     */
    async mkcol(relPath = '') {
        const dirPath = relPath
            ? (relPath.endsWith('/') ? relPath : `${relPath}/`)
            : '';
        const res = await this.request('MKCOL', dirPath);
        if (res.status === 201 || res.status === 200 || res.status === 204 || res.status === 405 || res.status === 301) {
            return { ok: true, status: res.status, supported: true };
        }
        if (res.status === 403 || res.status === 400 || res.status === 501) {
            return { ok: false, status: res.status, supported: res.status !== 501 };
        }
        if (res.status === 409) {
            // Parent missing — create parent recursively once.
            const parent = parentDirOf(dirPath);
            if (parent) {
                await this.mkcol(parent);
                const retry = await this.request('MKCOL', dirPath);
                if (retry.ok || retry.status === 405) {
                    return { ok: true, status: retry.status, supported: true };
                }
            }
        }
        return { ok: false, status: res.status, supported: true };
    }

    /**
     * Upload binary bytes via PUT with Content-Type: application/octet-stream
     * (never sets Content-Encoding: gzip so WebDAV stores the raw .gz archive verbatim).
     * Automatically tries MKCOL on 409 Conflict (missing directory) and retries PUT once.
     * @param {string} relPath
     * @param {Uint8Array} bytes
     * @returns {Promise<void>}
     */
    async putBytes(relPath, bytes) {
        const doPut = () => this.request('PUT', relPath, {
            body: bytes,
            headers: { 'Content-Type': 'application/octet-stream' },
        });

        let res = await doPut();
        if (res.status === 409) {
            const parent = parentDirOf(relPath);
            await this.mkcol('');
            if (parent) {
                await this.mkcol(parent);
            }
            res = await doPut();
        }
        if (!res.ok) {
            const body = await res.text().catch(() => '');
            throw new WebDavError(`PUT ${relPath} failed with HTTP ${res.status}: ${body.slice(0, 200)}`, {
                status: res.status,
                body,
                method: 'PUT',
                url: relPath,
            });
        }
        this.bytesUploaded += bytes.byteLength;
    }

    /**
     * Delete a file from WebDAV. Treats 404 as already deleted.
     * @param {string} relPath
     * @returns {Promise<void>}
     */
    async deleteFile(relPath) {
        const res = await this.request('DELETE', relPath);
        if (res.status === 404 || res.ok) return;
        const body = await res.text().catch(() => '');
        throw new WebDavError(`DELETE ${relPath} failed with HTTP ${res.status}: ${body.slice(0, 200)}`, {
            status: res.status,
            body,
            method: 'DELETE',
            url: relPath,
        });
    }

    /**
     * Ensure root directory and flat `blobs/` directory exist.
     * Degrades gracefully if the proxy does not support MKCOL.
     * @returns {Promise<{ mkcolSupported: boolean }>}
     */
    async ensureBaseStructure() {
        let mkcolSupported = true;
        try {
            const rootRes = await this.mkcol('');
            if (!rootRes.supported) mkcolSupported = false;
        } catch {
            mkcolSupported = false;
        }
        if (mkcolSupported) {
            try {
                const blobsRes = await this.mkcol(BLOBS_DIR);
                if (!blobsRes.supported) mkcolSupported = false;
            } catch {
                mkcolSupported = false;
            }
        }
        return { mkcolSupported };
    }

    /**
     * Run a full connectivity diagnostic (MKCOL / PUT / GET / DELETE probe).
     * @returns {Promise<{ ok: boolean, latencyMs: number, corsBlocked: boolean, mkcolSupported: boolean, status?: number, error?: string, suggestion?: string }>}
     */
    async testConnection() {
        const start = Date.now();
        const probePath = `.st-sync-probe-${start}.tmp`;
        const probePayload = new TextEncoder().encode(`st-webdav-sync-probe:${start}`);
        let mkcolSupported = false;

        try {
            const baseCheck = await this.ensureBaseStructure();
            mkcolSupported = baseCheck.mkcolSupported;

            await this.putBytes(probePath, probePayload);
            const fetched = await this.getBytes(probePath);
            if (!fetched || new TextDecoder().decode(fetched) !== `st-webdav-sync-probe:${start}`) {
                throw new WebDavError('Probe read-back mismatch (server or proxy altered payload)');
            }
            await this.deleteFile(probePath).catch(() => {});

            return {
                ok: true,
                latencyMs: Date.now() - start,
                corsBlocked: false,
                mkcolSupported,
            };
        } catch (err) {
            await this.deleteFile(probePath).catch(() => {});
            const msg = err?.message || String(err);
            const isNetworkOrCors = err instanceof WebDavError && err.status === 0 && /Failed to fetch|NetworkError|CORS|Network error/i.test(msg);
            let suggestion = '';
            if (isNetworkOrCors && this.proxyMode === 'direct') {
                suggestion = '可能遇到浏览器 CORS 跨域拦截。请切换到「内置 /proxy 代理」（TauriTavern 原生支持，原版 ST 需开启 enableCorsProxy: true），或改用自定义代理 URL / 跨平台后端插件。';
            } else if (err?.status === 401) {
                suggestion = '认证失败：坚果云请务必使用在「安全选项 → 第三方应用管理」生成的【应用密码】，而非登录密码。';
            } else if (err?.status === 404 || err?.status === 409) {
                suggestion = '远端根目录不存在。请先在坚果云网盘内手动创建目标文件夹（如 st-sync），再重新测试。';
            } else if (err?.status === 403) {
                suggestion = '权限被拒绝。若走内置 /proxy，请确认 TauriTavern 授权弹窗已允许该域名，或检查目录权限。';
            } else if (err?.status === 503 || err?.status === 429) {
                suggestion = '触发 WebDAV 限流（坚果云免费版限制 600 次/30 分钟），请稍等 30 分钟后再试。';
            }
            return {
                ok: false,
                latencyMs: Date.now() - start,
                corsBlocked: isNetworkOrCors,
                mkcolSupported,
                status: err?.status ?? 0,
                error: msg,
                suggestion,
            };
        }
    }
}
