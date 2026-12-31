/**
 * Cross-platform optional SillyTavern Server Plugin for WebDAV Chat Sync.
 * Works on Windows, macOS, Linux, Docker, and Termux when `enableServerPlugins: true`.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTENSION_VERSION, inferProviderFromBaseUrl } from '../core/presets.js';
import { SyncEngine } from '../core/sync-engine.js';
import { normalizeTrafficState } from '../core/traffic.js';
import { WebDavClient } from '../core/webdav.js';
import { FileStateStore, FsLocalAdapter, writeFileAtomic } from './fs-adapter.mjs';
import { DailyScheduler } from './scheduler.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let configPath;
export const version = EXTENSION_VERSION;

export const info = {
    id: 'st-webdav-sync',
    name: 'WebDAV Chat Sync',
    description: 'Cross-platform unattended WebDAV chat & World Info synchronizer (Gzip + zero-PROPFIND manifest).',
};

const DEFAULT_CONFIG = {
    baseUrl: 'https://dav.jianguoyun.com/dav/st-sync/',
    username: '',
    password: '',
    deviceId: `st-server-${os.hostname()}`.slice(0, 40),
    userDataDir: '',
    userHandle: 'default-user',
    includeCharacters: false,
    includeChats: true,
    includeGroups: true,
    includeWorlds: true,
    safeDelete: true,
    minIntervalMs: 260,
    scheduleEnabled: false,
    scheduleTime: '05:00',
};

let config = { ...DEFAULT_CONFIG };
/** @type {FileStateStore} */
let stateStore;
let running = false;
/** @type {any} */
let lastReport = null;
/** @type {string} */
let lastSyncAt = '';

/** @type {DailyScheduler | null} */
let scheduler = null;

/**
 * Load persisted config from `server-plugin/config.json`.
 */
async function loadConfig() {
    try {
        const raw = JSON.parse(await fs.readFile(configPath, 'utf8'));
        config = { ...DEFAULT_CONFIG, ...raw };
    } catch {
        config = { ...DEFAULT_CONFIG };
    }
}

/**
 * Save persisted config atomically.
 */
async function saveConfig(next) {
    await writeFileAtomic(configPath, JSON.stringify(next, null, 2));
}

// Never reuse a stored password for a different WebDAV target or account.
function mergeConfig(body) {
    const sameAccount = (body.baseUrl === undefined || body.baseUrl === config.baseUrl)
        && (body.username === undefined || body.username === config.username);
    return {
        ...config,
        baseUrl: body.baseUrl !== undefined ? String(body.baseUrl).trim() : config.baseUrl,
        username: body.username !== undefined ? String(body.username).trim() : config.username,
        password: body.password ? String(body.password) : (sameAccount ? config.password : ''),
        deviceId: body.deviceId ? String(body.deviceId).trim() : config.deviceId,
        includeCharacters: body.includeCharacters ?? config.includeCharacters,
        includeChats: body.includeChats ?? config.includeChats,
        includeGroups: body.includeGroups ?? config.includeGroups,
        includeWorlds: body.includeWorlds ?? config.includeWorlds,
        safeDelete: body.safeDelete ?? config.safeDelete,
        minIntervalMs: body.minIntervalMs !== undefined ? Math.max(0, Number(body.minIntervalMs)) : config.minIntervalMs,
        scheduleEnabled: body.scheduleEnabled ?? config.scheduleEnabled,
        scheduleTime: body.scheduleTime ? String(body.scheduleTime) : config.scheduleTime,
    };
}

/**
 * Resolve active SillyTavern user data directory (`data/<userHandle>/`).
 * @param {any} [req]
 * @returns {string}
 */
function resolveUserDataDir(req) {
    if (req?.user?.directories?.root) {
        return req.user.directories.root;
    }
    if (config.userDataDir) {
        return config.userDataDir;
    }
    return path.join(process.cwd(), 'data', config.userHandle || 'default-user');
}

/**
 * Build direct Node.js WebDAV client (zero CORS restrictions).
 * @param {Partial<typeof DEFAULT_CONFIG>} [overrides]
 */
function createWebDav(overrides = {}) {
    const merged = { ...config, ...overrides };
    return new WebDavClient({
        baseUrl: merged.baseUrl,
        username: merged.username,
        password: merged.password,
        proxyMode: 'direct',
        minIntervalMs: Number(merged.minIntervalMs ?? 260),
    });
}

/**
 * Execute a server-side sync run with concurrency guard.
 * @param {{ dryRun?: boolean, forceUnlock?: boolean, filterKeys?: string[], pullOnly?: boolean, decisions?: any[], inspect?: boolean, cleanup?: boolean, ignored?: boolean, choices?: any[], userDataDir?: string }} [opts]
 */
async function runSync(opts = {}, active = config) {
    if (running) {
        throw new Error('后端同步正在进行中，请稍候。');
    }
    if (!active.baseUrl) {
        throw new Error('请先配置 WebDAV 目录地址并保存到后端插件。');
    }

    running = true;
    try {
        const targetDir = opts.userDataDir || resolveUserDataDir();
        const adapter = new FsLocalAdapter(targetDir);
        const isJianguoyun = inferProviderFromBaseUrl(active.baseUrl).providerId === 'jianguoyun';
        const storedTraffic = isJianguoyun ? normalizeTrafficState(await stateStore.getTraffic()) : null;
        const engine = new SyncEngine({
            webdav: createWebDav(active),
            localAdapter: adapter,
            stateStore,
            options: {
                deviceId: active.deviceId || `st-server-${os.hostname()}`,
                includeCharacters: Boolean(active.includeCharacters),
                includeChats: Boolean(active.includeChats),
                includeGroups: Boolean(active.includeGroups),
                includeWorlds: Boolean(active.includeWorlds),
                safeDelete: Boolean(active.safeDelete),
                trafficState: storedTraffic,
            },
        });

        if (opts.ignored) return await engine.ignoredChats(opts.choices);
        const report = opts.cleanup ? await engine.cleanupChats(opts.choices) : await engine.sync({
            dryRun: Boolean(opts.dryRun),
            forceUnlock: Boolean(opts.forceUnlock),
            filterKeys: opts.filterKeys,
            pullOnly: Boolean(opts.pullOnly),
            decisions: opts.decisions,
            inspect: Boolean(opts.inspect),
        });

        let latestTraffic = null;
        if (isJianguoyun && report.traffic) {
            latestTraffic = report.traffic;
            await stateStore.setTraffic(latestTraffic);
        }

        if (!opts.dryRun) {
            lastReport = report;
            lastSyncAt = report.finishedAt || new Date().toISOString();
        }
        return { ...report, traffic: latestTraffic };
    } finally {
        running = false;
    }
}

/**
 * Initialize plugin and register routes under `/api/plugins/st-webdav-sync/*`.
 * @param {any} router Express Router provided by SillyTavern
 */
export async function init(router, { dataDir = __dirname, updateStatus = 'manual' } = {}) {
    configPath = path.join(dataDir, 'config.json');
    stateStore = new FileStateStore(path.join(dataDir, 'state', 'sync-state.json'));
    await loadConfig();
    lastSyncAt = await stateStore.getLastSyncAt();

    scheduler = new DailyScheduler({
        enabled: config.scheduleEnabled,
        time: config.scheduleTime,
        onTick: async () => {
            console.info(`[st-webdav-sync] Starting scheduled sync (${config.scheduleTime})...`);
            const report = await runSync({ dryRun: false });
            console.info(
                `[st-webdav-sync] Scheduled sync finished: ↑${report.uploadedCount} ↓${report.downloadedCount} conflicts=${report.conflictCount} errors=${report.errors.length}`
            );
        },
    });
    scheduler.configure({ enabled: config.scheduleEnabled, time: config.scheduleTime });

    router.get('/health', (_req, res) => {
        res.json({
            ok: true,
            id: info.id,
            scopedSync: true,
            reviewSync: true,
            cleanupChats: true,
            deviceDeletion: true,
            updateStatus,
            version: EXTENSION_VERSION,
            platform: process.platform,
            running,
            scheduleEnabled: config.scheduleEnabled,
            scheduleTime: config.scheduleTime,
            nextRunAt: scheduler?.getNextRunAt() || null,
        });
    });

    router.get('/config', (_req, res) => {
        const { password, ...safeConfig } = config;
        res.json({
            ok: true,
            config: {
                ...safeConfig,
                hasPassword: Boolean(password),
            },
            nextRunAt: scheduler?.getNextRunAt() || null,
        });
    });

    router.post('/config', async (req, res) => {
        try {
            const body = req.body || {};
            const capturedRoot = req.user?.directories?.root;
            const next = mergeConfig(body);
            next.userDataDir = body.userDataDir ? String(body.userDataDir).trim() : (capturedRoot || config.userDataDir);
            await saveConfig(next);
            config = next;
            scheduler?.configure({ enabled: config.scheduleEnabled, time: config.scheduleTime });
            res.json({
                ok: true,
                nextRunAt: scheduler?.getNextRunAt() || null,
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || String(err) });
        }
    });

    router.post('/test', async (req, res) => {
        try {
            const body = req.body || {};
            const client = createWebDav(mergeConfig(body));
            const diag = await client.testConnection();
            res.json(diag);
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || String(err) });
        }
    });

    router.post('/ignored', async (req, res) => {
        try {
            const { operation, choices, settings } = req.body || {};
            if (operation !== 'list' && !(operation === 'restore' && Array.isArray(choices) && choices.length)) {
                return res.status(400).json({ ok: false, error: '忽略记录请求无效' });
            }
            const report = await runSync({
                ignored: true, userDataDir: resolveUserDataDir(req),
                choices: operation === 'restore' ? choices : undefined,
            }, mergeConfig(settings || {}));
            res.json({ ok: true, report });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/cleanup', async (req, res) => {
        try {
            const { operation, choices, settings } = req.body || {};
            if (operation !== 'scan' && !(operation === 'apply' && Array.isArray(choices) && choices.length)) {
                return res.status(400).json({ ok: false, error: '清理请求无效' });
            }
            const report = await runSync({
                cleanup: true, dryRun: operation === 'scan', userDataDir: resolveUserDataDir(req),
                choices: operation === 'apply' ? choices : undefined,
            }, mergeConfig(settings || {}));
            res.json({ ok: true, report });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    router.post('/sync', async (req, res) => {
        try {
            const body = req.body || {};
            const userDataDir = resolveUserDataDir(req);
            if (body.filterKeys != null && (!Array.isArray(body.filterKeys)
                || !body.filterKeys.every(key => typeof key === 'string'))) {
                return res.status(400).json({ ok: false, error: '无效的同步范围' });
            }
            const report = await runSync({
                dryRun: Boolean(body.dryRun),
                forceUnlock: Boolean(body.forceUnlock),
                userDataDir,
                filterKeys: body.filterKeys,
                pullOnly: Boolean(body.pullOnly),
                decisions: body.decisions,
                inspect: Boolean(body.inspect),
            }, mergeConfig(body.settings || {}));
            res.json({ ok: true, report });
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || String(err) });
        }
    });

    router.post('/traffic', async (req, res) => {
        try {
            const incoming = req.body?.traffic;
            if (!incoming || typeof incoming !== 'object') {
                res.status(400).json({ ok: false, error: 'Missing traffic payload' });
                return;
            }
            const normalized = normalizeTrafficState(incoming);
            await stateStore.setTraffic(normalized);
            res.json({ ok: true, traffic: normalized });
        } catch (err) {
            res.status(500).json({ ok: false, error: err?.message || String(err) });
        }
    });

    router.get('/status', async (req, res) => {
        const since = String(req.query?.since || '');
        const [logs, traffic] = await Promise.all([
            stateStore.getLogs(),
            stateStore.getTraffic(),
        ]);
        /** @type {Set<string>} */
        const updatedKeys = new Set();
        if (since) {
            for (const entry of logs) {
                if (entry.finishedAt && entry.finishedAt > since && Array.isArray(entry.updatedLocalKeys)) {
                    for (const k of entry.updatedLocalKeys) updatedKeys.add(k);
                }
            }
        }
        res.json({
            ok: true,
            running,
            lastSyncAt,
            lastReport,
            traffic: traffic ? normalizeTrafficState(traffic) : null,
            nextRunAt: scheduler?.getNextRunAt() || null,
            updatedKeysSince: Array.from(updatedKeys),
        });
    });

    router.get('/logs', async (_req, res) => {
        const logs = await stateStore.getLogs();
        res.json({
            ok: true,
            logs: logs.slice().reverse(),
        });
    });
}

/**
 * Clean shutdown hook called by SillyTavern on server exit.
 */
export async function exit() {
    scheduler?.stop();
}
