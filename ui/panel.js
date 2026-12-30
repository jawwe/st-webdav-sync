/**
 * Settings panel UI, sync orchestration bindings, and progress/report rendering.
 */

import { formatBytes } from '../core/protocol.js';
import { SyncEngine } from '../core/sync-engine.js';
import { WebDavClient } from '../core/webdav.js';
import { IndexedDbStateStore, loadLocalPassword, saveLocalPassword } from './indexeddb-state.js';
import {
    SERVER_PLUGIN_BASE,
    StFrontendAdapter,
    getActiveChatKey,
    getJsonHeaders,
    getStContext,
    refreshUiAfterSync,
} from './st-adapter.js';

export const SETTINGS_KEY = 'st_webdav_sync';

export const DEFAULT_SETTINGS = {
    baseUrl: 'https://dav.jianguoyun.com/dav/st-sync/',
    username: '',
    password: '',
    storePasswordLocalOnly: true,
    proxyMode: 'auto', // 'auto' | 'st-proxy' | 'direct' | 'custom-proxy'
    proxyUrl: '',
    deviceId: '',
    includeCharacters: false,
    includeChats: true,
    includeGroups: true,
    includeWorlds: true,
    conflictStrategy: 'keep-both', // 'keep-both' | 'prefer-remote' | 'prefer-local'
    safeDelete: true,
    minIntervalMs: 260,
    autoPullOnStartup: false,
    frontendIntervalMinutes: 0,
};

/**
 * Escape HTML special characters before injecting text into DOM.
 * @param {any} str
 * @returns {string}
 */
function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Generate a stable default device label.
 * @param {boolean} isTauriTavern
 * @returns {string}
 */
function makeDefaultDeviceId(isTauriTavern) {
    const prefix = isTauriTavern ? 'tauritavern' : 'sillytavern';
    const rand = Math.random().toString(36).slice(2, 7);
    return `${prefix}-${rand}`;
}

/**
 * Resolve effective WebDAV proxy mode from settings and runtime environment.
 * @param {typeof DEFAULT_SETTINGS} settings
 * @param {boolean} isTauriTavern
 * @returns {'direct' | 'st-proxy' | 'custom-proxy'}
 */
function resolveProxyMode(settings, isTauriTavern) {
    if (settings.proxyMode === 'auto') {
        return isTauriTavern ? 'st-proxy' : 'st-proxy';
    }
    if (settings.proxyMode === 'direct' || settings.proxyMode === 'st-proxy' || settings.proxyMode === 'custom-proxy') {
        return settings.proxyMode;
    }
    return 'st-proxy';
}

/**
 * Build a human-readable compression & traffic summary line.
 * @param {any} report
 * @returns {string}
 */
function formatReportSummary(report) {
    const parts = [];
    if (report.dryRun) {
        parts.push(`预览完成：待上传 ${report.counts.push}，待下载 ${report.counts.pull}，冲突 ${report.counts.conflict}`);
        if (report.counts.deleteRemote > 0 || report.counts.deleteLocal > 0) {
            parts.push(`删除标记 ${report.counts.deleteRemote + report.counts.deleteLocal}`);
        }
    } else {
        parts.push(`上传 ${report.uploadedCount}，下载 ${report.downloadedCount}，冲突 ${report.conflictCount}`);
        if (report.uploadedRawBytes > 0) {
            const pct = Math.max(0, Math.round((1 - report.uploadedGzBytes / report.uploadedRawBytes) * 100));
            parts.push(`上传流量 ${formatBytes(report.uploadedRawBytes)} → ${formatBytes(report.uploadedGzBytes)} (省 ${pct}%)`);
        }
        if (report.downloadedRawBytes > 0) {
            parts.push(`下载 ${formatBytes(report.downloadedGzBytes)} (解压 ${formatBytes(report.downloadedRawBytes)})`);
        }
        if (report.requestsMade) {
            parts.push(`HTTP 请求 ${report.requestsMade} 次`);
        }
        if (report.rateLimited) {
            parts.push(`⚠ 触发限流已保存断点，剩余 ${report.remainingCount} 项`);
        }
    }
    return parts.join(' ｜ ');
}

/**
 * Load and initialize extension settings cleanly inside `context.extensionSettings`.
 * @param {boolean} isTauriTavern
 * @returns {typeof DEFAULT_SETTINGS}
 */
export function loadSettings(isTauriTavern) {
    const ctx = getStContext();
    ctx.extensionSettings[SETTINGS_KEY] = ctx.extensionSettings[SETTINGS_KEY] || {};
    const store = ctx.extensionSettings[SETTINGS_KEY];
    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (store[k] === undefined) store[k] = v;
    }
    if (!store.deviceId) {
        store.deviceId = makeDefaultDeviceId(isTauriTavern);
        ctx.saveSettingsDebounced?.();
    }
    return store;
}

/**
 * Get effective password (localStorage first when local-only mode is enabled).
 * @param {typeof DEFAULT_SETTINGS} settings
 * @returns {string}
 */
export function getEffectivePassword(settings) {
    if (settings.storePasswordLocalOnly) {
        return loadLocalPassword() || settings.password || '';
    }
    return settings.password || loadLocalPassword() || '';
}

/**
 * Build configured WebDavClient for frontend mode.
 * @param {typeof DEFAULT_SETTINGS} settings
 * @param {boolean} isTauriTavern
 * @returns {WebDavClient}
 */
function buildWebDavClient(settings, isTauriTavern) {
    const ctx = getStContext();
    return new WebDavClient({
        baseUrl: settings.baseUrl,
        username: settings.username,
        password: getEffectivePassword(settings),
        proxyMode: resolveProxyMode(settings, isTauriTavern),
        proxyUrl: settings.proxyUrl,
        minIntervalMs: Number(settings.minIntervalMs ?? 260),
        getExtraHeaders: () => (typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {}),
    });
}

/**
 * Mount the extension UI panel into `#extensions_settings2` (fallback `#extensions_settings`).
 * @param {{ isTauriTavern: boolean, serverPlugin: { available: boolean, info?: any } }} env
 * @returns {Promise<{ runFrontendSync: (opts?: any) => Promise<void> }>}
 */
export async function mountPanel(env) {
    const settings = loadSettings(env.isTauriTavern);
    const stateStore = new IndexedDbStateStore();
    const adapter = new StFrontendAdapter();
    let isRunning = false;
    /** @type {number | null} */
    let intervalTimer = null;

    const badgeText = env.isTauriTavern
        ? 'TauriTavern（前端 + /proxy 代理）'
        : env.serverPlugin.available
            ? 'SillyTavern（已联动跨平台后端插件 ✓）'
            : 'SillyTavern（纯前端模式）';
    const badgeClass = env.serverPlugin.available ? 'stws-badge-server' : (env.isTauriTavern ? 'stws-badge-tauri' : 'stws-badge-web');

    const rootHtml = `
<div id="st_webdav_sync_container" class="extension_container">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>WebDAV 聊天同步</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content stws-panel">
      <div class="stws-row stws-between">
        <span class="stws-badge ${badgeClass}">${escapeHtml(badgeText)}</span>
        <span id="stws_status_dot" class="stws-status-text">就绪</span>
      </div>

      <div class="stws-group">
        <label>WebDAV 目录地址（需提前在网盘创建该目录）</label>
        <input id="stws_base_url" type="text" class="text_pole" placeholder="https://dav.jianguoyun.com/dav/st-sync/" value="${escapeHtml(settings.baseUrl)}" />

        <div class="stws-grid-2">
          <div>
            <label>账号 / 邮箱</label>
            <input id="stws_username" type="text" class="text_pole" placeholder="your@email.com" value="${escapeHtml(settings.username)}" />
          </div>
          <div>
            <label>应用密码（坚果云专用）</label>
            <input id="stws_password" type="password" class="text_pole" placeholder="填写应用密码" value="${escapeHtml(getEffectivePassword(settings))}" />
          </div>
        </div>

        <label class="checkbox_label stws-check">
          <input id="stws_pwd_local" type="checkbox" ${settings.storePasswordLocalOnly ? 'checked' : ''} />
          <span>密码仅保存在本设备 localStorage（不随酒馆设置导出）</span>
        </label>

        <div class="stws-grid-2">
          <div>
            <label>传输模式（解决 CORS）</label>
            <select id="stws_proxy_mode" class="text_pole">
              <option value="auto" ${settings.proxyMode === 'auto' ? 'selected' : ''}>自动（优先 /proxy 代理）</option>
              <option value="st-proxy" ${settings.proxyMode === 'st-proxy' ? 'selected' : ''}>内置 /proxy 代理</option>
              <option value="direct" ${settings.proxyMode === 'direct' ? 'selected' : ''}>直连 WebDAV</option>
              <option value="custom-proxy" ${settings.proxyMode === 'custom-proxy' ? 'selected' : ''}>自定义代理 URL</option>
            </select>
          </div>
          <div>
            <label>设备标识</label>
            <input id="stws_device_id" type="text" class="text_pole" value="${escapeHtml(settings.deviceId)}" />
          </div>
        </div>

        <div id="stws_custom_proxy_row" style="${settings.proxyMode === 'custom-proxy' ? '' : 'display:none;'}">
          <label>自定义代理 URL（支持 {url} 占位符）</label>
          <input id="stws_proxy_url" type="text" class="text_pole" placeholder="https://your-worker.example.com/?url={url}" value="${escapeHtml(settings.proxyUrl)}" />
        </div>
      </div>

      <div class="stws-group">
        <div class="stws-checks-row">
          <label class="checkbox_label stws-check">
            <input id="stws_inc_chats" type="checkbox" ${settings.includeChats ? 'checked' : ''} />
            <span>单聊</span>
          </label>
          <label class="checkbox_label stws-check">
            <input id="stws_inc_groups" type="checkbox" ${settings.includeGroups ? 'checked' : ''} />
            <span>群组与群聊</span>
          </label>
          <label class="checkbox_label stws-check">
            <input id="stws_inc_worlds" type="checkbox" ${settings.includeWorlds ? 'checked' : ''} />
            <span>世界书</span>
          </label>
          <label class="checkbox_label stws-check" title="角色卡 PNG 体积较大且不再二次压缩，会消耗更多 WebDAV 上传额度，默认关闭">
            <input id="stws_inc_chars" type="checkbox" ${settings.includeCharacters ? 'checked' : ''} />
            <span>角色卡 PNG（默认关闭）</span>
          </label>
        </div>

        <div class="stws-grid-2">
          <div>
            <label>冲突处理策略</label>
            <select id="stws_conflict" class="text_pole">
              <option value="keep-both" ${settings.conflictStrategy === 'keep-both' ? 'selected' : ''}>保留双方副本（推荐）</option>
              <option value="prefer-remote" ${settings.conflictStrategy === 'prefer-remote' ? 'selected' : ''}>远端优先（本地存副本）</option>
              <option value="prefer-local" ${settings.conflictStrategy === 'prefer-local' ? 'selected' : ''}>本地优先（远端存副本）</option>
            </select>
          </div>
          <div>
            <label>请求间隔 ms（坚果云限流保护）</label>
            <input id="stws_interval_ms" type="number" min="0" max="5000" step="20" class="text_pole" value="${escapeHtml(settings.minIntervalMs)}" />
          </div>
        </div>

        <label class="checkbox_label stws-check">
          <input id="stws_safe_delete" type="checkbox" ${settings.safeDelete ? 'checked' : ''} />
          <span>安全删除模式（不在对端静默物理删除）</span>
        </label>

        <div class="stws-grid-2">
          <label class="checkbox_label stws-check">
            <input id="stws_auto_pull" type="checkbox" ${settings.autoPullOnStartup ? 'checked' : ''} />
            <span>启动时自动拉取更新</span>
          </label>
          <div>
            <label>开页定时同步（分钟，0关闭）</label>
            <input id="stws_fe_interval" type="number" min="0" max="1440" class="text_pole" value="${escapeHtml(settings.frontendIntervalMinutes)}" />
          </div>
        </div>
      </div>

      ${env.serverPlugin.available ? `
      <div class="stws-group stws-server-box">
        <div class="stws-row stws-between">
          <b>跨平台后端插件（无人值守定时同步）</b>
          <span id="stws_srv_next" class="stws-muted">读取中...</span>
        </div>
        <div class="stws-grid-2">
          <label class="checkbox_label stws-check">
            <input id="stws_srv_enabled" type="checkbox" />
            <span>启用每日定时同步</span>
          </label>
          <div>
            <label>每日执行时间（本机时区）</label>
            <input id="stws_srv_time" type="time" class="text_pole" value="05:00" />
          </div>
        </div>
        <div class="stws-btn-row">
          <button id="stws_btn_srv_save" class="menu_button" type="button">保存到后端插件</button>
          <button id="stws_btn_srv_test" class="menu_button" type="button">后端测试连接</button>
          <button id="stws_btn_srv_sync" class="menu_button" type="button">立即触发后端同步</button>
        </div>
      </div>
      ` : ''}

      <div class="stws-btn-row">
        <button id="stws_btn_test" class="menu_button" type="button">测试连接</button>
        <button id="stws_btn_preview" class="menu_button" type="button">预览变更</button>
        <button id="stws_btn_sync_all" class="menu_button stws-btn-primary" type="button">全量/增量同步</button>
        <button id="stws_btn_sync_cur" class="menu_button" type="button">同步当前聊天</button>
      </div>

      <div id="stws_progress_wrap" class="stws-progress-wrap" style="display:none;">
        <div class="stws-progress-bar"><div id="stws_progress_fill" class="stws-progress-fill"></div></div>
        <div id="stws_progress_text" class="stws-muted"></div>
      </div>

      <div id="stws_report" class="stws-report" style="display:none;"></div>

      <div class="stws-row stws-between stws-footer">
        <button id="stws_btn_logs" class="menu_button stws-btn-sm" type="button">查看日志</button>
        <button id="stws_btn_clear_base" class="menu_button stws-btn-sm" type="button">清空本地基线</button>
      </div>
      <div id="stws_logs" class="stws-logs" style="display:none;"></div>
    </div>
  </div>
</div>`;

    const container = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!container) {
        console.warn('[WebDAV Sync] Extensions settings container not found.');
        return { runFrontendSync: async () => {} };
    }
    container.insertAdjacentHTML('beforeend', rootHtml);

    const $ = (sel) => /** @type {HTMLElement | null} */ (document.querySelector(sel));
    const $val = (sel) => /** @type {HTMLInputElement | HTMLSelectElement} */ (document.querySelector(sel));

    const saveFromInputs = () => {
        const ctx = getStContext();
        settings.baseUrl = $val('#stws_base_url').value.trim();
        settings.username = $val('#stws_username').value.trim();
        const pwd = $val('#stws_password').value;
        settings.storePasswordLocalOnly = /** @type {HTMLInputElement} */ ($('#stws_pwd_local')).checked;
        if (settings.storePasswordLocalOnly) {
            saveLocalPassword(pwd);
            settings.password = '';
        } else {
            settings.password = pwd;
            saveLocalPassword('');
        }
        settings.proxyMode = $val('#stws_proxy_mode').value;
        settings.proxyUrl = $val('#stws_proxy_url').value.trim();
        settings.deviceId = $val('#stws_device_id').value.trim() || makeDefaultDeviceId(env.isTauriTavern);
        settings.includeCharacters = /** @type {HTMLInputElement} */ ($('#stws_inc_chars')).checked;
        settings.includeChats = /** @type {HTMLInputElement} */ ($('#stws_inc_chats')).checked;
        settings.includeGroups = /** @type {HTMLInputElement} */ ($('#stws_inc_groups')).checked;
        settings.includeWorlds = /** @type {HTMLInputElement} */ ($('#stws_inc_worlds')).checked;
        settings.conflictStrategy = $val('#stws_conflict').value;
        settings.safeDelete = /** @type {HTMLInputElement} */ ($('#stws_safe_delete')).checked;
        settings.minIntervalMs = Math.max(0, Number($val('#stws_interval_ms').value || 260));
        settings.autoPullOnStartup = /** @type {HTMLInputElement} */ ($('#stws_auto_pull')).checked;
        settings.frontendIntervalMinutes = Math.max(0, Number($val('#stws_fe_interval').value || 0));

        const proxyRow = $('#stws_custom_proxy_row');
        if (proxyRow) proxyRow.style.display = settings.proxyMode === 'custom-proxy' ? '' : 'none';

        ctx.saveSettingsDebounced?.();
        resetFrontendTimer();
    };

    const setStatus = (text) => {
        const dot = $('#stws_status_dot');
        if (dot) dot.textContent = text;
    };

    const setProgress = (visible, pct = 0, text = '') => {
        const wrap = $('#stws_progress_wrap');
        const fill = $('#stws_progress_fill');
        const label = $('#stws_progress_text');
        if (wrap) wrap.style.display = visible ? '' : 'none';
        if (fill) fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
        if (label) label.textContent = text;
    };

    const renderReport = (report, title = '') => {
        const el = $('#stws_report');
        if (!el) return;
        const lines = [];
        if (title) lines.push(`<div class="stws-report-title">${escapeHtml(title)}</div>`);
        lines.push(`<div>${escapeHtml(formatReportSummary(report))}</div>`);
        if (report.conflictCopies?.length > 0) {
            lines.push(`<div class="stws-warn">冲突副本已保留：${report.conflictCopies.map((c) => escapeHtml(c.copy)).join('、')}</div>`);
        }
        if (report.missingCharacters?.length > 0) {
            lines.push(`<div class="stws-warn">本机缺少以下角色卡（已跳过对应聊天，请补导入后重试）：${report.missingCharacters.map(escapeHtml).join('、')}</div>`);
        }
        if (report.remoteDeletedSkipped?.length > 0) {
            lines.push(`<div class="stws-muted">安全删除模式跳过 ${report.remoteDeletedSkipped.length} 项删除操作。</div>`);
        }
        if (report.errors?.length > 0) {
            lines.push(`<div class="stws-err">错误 (${report.errors.length})：${escapeHtml(report.errors.slice(0, 3).map((e) => e.message).join('；'))}</div>`);
        }
        if (report.dryRun && report.actions?.length > 0) {
            const previewList = report.actions.slice(0, 20).map((a) => `<li>[${escapeHtml(a.action)}] ${escapeHtml(a.label)}</li>`).join('');
            const more = report.actions.length > 20 ? `<li>… 另有 ${report.actions.length - 20} 项</li>` : '';
            lines.push(`<ul class="stws-preview-list">${previewList}${more}</ul>`);
        }
        el.innerHTML = lines.join('');
        el.style.display = '';
    };

    const runFrontendSync = async ({ dryRun = false, filterKeys = null, pullOnly = false } = {}) => {
        if (isRunning) {
            globalThis.toastr?.warning('同步正在进行中，请稍候。', 'WebDAV Sync');
            return;
        }
        saveFromInputs();
        if (!settings.baseUrl) {
            globalThis.toastr?.error('请先填写 WebDAV 目录地址。', 'WebDAV Sync');
            return;
        }

        isRunning = true;
        setStatus(dryRun ? '预览中...' : '同步中...');
        setProgress(true, 10, '正在连接 WebDAV...');
        try {
            const webdav = buildWebDavClient(settings, env.isTauriTavern);
            const engine = new SyncEngine({
                webdav,
                localAdapter: adapter,
                stateStore,
                options: {
                    deviceId: settings.deviceId,
                    includeCharacters: settings.includeCharacters,
                    includeChats: settings.includeChats,
                    includeGroups: settings.includeGroups,
                    includeWorlds: settings.includeWorlds,
                    conflictStrategy: /** @type {any} */ (settings.conflictStrategy),
                    safeDelete: settings.safeDelete,
                    onProgress: ({ phase, current, total, message }) => {
                        const pct = phase === 'scan' ? 15 : (total > 0 ? Math.round((current / total) * 90) + 10 : 50);
                        setProgress(true, pct, message);
                    },
                },
            });

            const report = await engine.sync({ dryRun, filterKeys, pullOnly });
            if (!dryRun && report.updatedLocalKeys.length > 0) {
                const reloaded = await refreshUiAfterSync(report.updatedLocalKeys);
                if (reloaded.reloadedChat) {
                    globalThis.toastr?.info('当前打开的聊天已同步更新，已自动刷新。', 'WebDAV Sync');
                }
            }
            renderReport(report, dryRun ? '变更预览' : (report.partial ? '部分同步完成（已保存断点）' : '同步完成'));
            setStatus(report.errors.length > 0 ? '有错误' : '完成');
            if (!dryRun && !report.errors.length && !pullOnly) {
                globalThis.toastr?.success(formatReportSummary(report), 'WebDAV Sync');
            }
        } catch (err) {
            setStatus('失败');
            renderReport({ errors: [{ message: err?.message || String(err) }], dryRun: false, uploadedCount: 0, downloadedCount: 0, conflictCount: 0, uploadedRawBytes: 0, uploadedGzBytes: 0, downloadedRawBytes: 0, downloadedGzBytes: 0 }, '同步失败');
            globalThis.toastr?.error(err?.message || String(err), 'WebDAV Sync');
        } finally {
            isRunning = false;
            setProgress(false);
        }
    };

    const resetFrontendTimer = () => {
        if (intervalTimer) {
            clearInterval(intervalTimer);
            intervalTimer = null;
        }
        const mins = Number(settings.frontendIntervalMinutes || 0);
        if (mins > 0) {
            intervalTimer = setInterval(() => {
                if (!isRunning) runFrontendSync({ pullOnly: false });
            }, mins * 60 * 1000);
        }
    };

    // Bind input change auto-save
    const inputSelectors = [
        '#stws_base_url', '#stws_username', '#stws_password', '#stws_pwd_local',
        '#stws_proxy_mode', '#stws_proxy_url', '#stws_device_id',
        '#stws_inc_chars', '#stws_inc_chats', '#stws_inc_groups', '#stws_inc_worlds',
        '#stws_conflict', '#stws_interval_ms', '#stws_safe_delete',
        '#stws_auto_pull', '#stws_fe_interval',
    ];
    for (const sel of inputSelectors) {
        $(sel)?.addEventListener('change', saveFromInputs);
    }

    $('#stws_btn_test')?.addEventListener('click', async () => {
        saveFromInputs();
        setStatus('测试中...');
        const el = $('#stws_report');
        if (el) {
            el.innerHTML = '<div>正在探测 WebDAV（MKCOL / PUT / GET / DELETE）...</div>';
            el.style.display = '';
        }
        const client = buildWebDavClient(settings, env.isTauriTavern);
        const res = await client.testConnection();
        if (el) {
            if (res.ok) {
                el.innerHTML = `<div class="stws-ok">✓ 连接成功！耗时 ${res.latencyMs}ms，MKCOL 支持：${res.mkcolSupported ? '是' : '否（将自动降级）'}</div>`;
                setStatus('连接正常');
            } else {
                el.innerHTML = `<div class="stws-err">✗ 连接失败：${escapeHtml(res.error)}</div>${res.suggestion ? `<div class="stws-warn">${escapeHtml(res.suggestion)}</div>` : ''}`;
                setStatus('连接失败');
            }
        }
    });

    $('#stws_btn_preview')?.addEventListener('click', () => runFrontendSync({ dryRun: true }));
    $('#stws_btn_sync_all')?.addEventListener('click', () => runFrontendSync({ dryRun: false }));
    $('#stws_btn_sync_cur')?.addEventListener('click', () => {
        const activeKey = getActiveChatKey();
        if (!activeKey) {
            globalThis.toastr?.info('当前没有打开的聊天。', 'WebDAV Sync');
            return;
        }
        runFrontendSync({ dryRun: false, filterKeys: [activeKey] });
    });

    $('#stws_btn_clear_base')?.addEventListener('click', async () => {
        await stateStore.clearBaselines();
        globalThis.toastr?.info('已清空本地基线缓存，下次同步将重新比对所有文件。', 'WebDAV Sync');
    });

    $('#stws_btn_logs')?.addEventListener('click', async () => {
        const el = $('#stws_logs');
        if (!el) return;
        if (el.style.display !== 'none') {
            el.style.display = 'none';
            return;
        }
        const logs = [];
        if (env.serverPlugin.available) {
            try {
                const res = await fetch(`${SERVER_PLUGIN_BASE}/logs`, { headers: getJsonHeaders() });
                if (res.ok) {
                    const data = await res.json();
                    for (const item of data.logs || []) {
                        logs.push(`[后端] ${item.finishedAt || item.loggedAt} — ${item.summary || ''}`);
                    }
                }
            } catch {
                // Ignore server log fetch failure.
            }
        }
        const feLogs = await stateStore.getLogs();
        for (const item of feLogs.slice(-15).reverse()) {
            logs.push(`[前端] ${item.finishedAt || item.loggedAt} — ${item.summary || ''}`);
        }
        el.innerHTML = logs.length > 0
            ? logs.map((l) => `<div>${escapeHtml(l)}</div>`).join('')
            : '<div class="stws-muted">暂无同步日志</div>';
        el.style.display = '';
    });

    // Server Plugin panel bindings (when available)
    if (env.serverPlugin.available) {
        const loadServerConfig = async () => {
            try {
                const res = await fetch(`${SERVER_PLUGIN_BASE}/config`, { headers: getJsonHeaders() });
                if (!res.ok) return;
                const data = await res.json();
                const cfg = data.config || {};
                const nextEl = $('#stws_srv_next');
                if (nextEl) {
                    nextEl.textContent = data.nextRunAt ? `下次：${new Date(data.nextRunAt).toLocaleString()}` : '定时未启用';
                }
                const enabledEl = /** @type {HTMLInputElement | null} */ ($('#stws_srv_enabled'));
                if (enabledEl) enabledEl.checked = Boolean(cfg.scheduleEnabled);
                const timeEl = /** @type {HTMLInputElement | null} */ ($('#stws_srv_time'));
                if (timeEl && cfg.scheduleTime) timeEl.value = cfg.scheduleTime;
            } catch {
                // Ignore initial fetch failure.
            }
        };

        await loadServerConfig();

        $('#stws_btn_srv_save')?.addEventListener('click', async () => {
            saveFromInputs();
            const payload = {
                baseUrl: settings.baseUrl,
                username: settings.username,
                password: getEffectivePassword(settings),
                deviceId: settings.deviceId,
                includeCharacters: settings.includeCharacters,
                includeChats: settings.includeChats,
                includeGroups: settings.includeGroups,
                includeWorlds: settings.includeWorlds,
                conflictStrategy: settings.conflictStrategy,
                safeDelete: settings.safeDelete,
                minIntervalMs: settings.minIntervalMs,
                scheduleEnabled: /** @type {HTMLInputElement} */ ($('#stws_srv_enabled')).checked,
                scheduleTime: $val('#stws_srv_time').value || '05:00',
            };
            const res = await fetch(`${SERVER_PLUGIN_BASE}/config`, {
                method: 'POST',
                headers: getJsonHeaders(),
                body: JSON.stringify(payload),
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.ok) {
                const nextEl = $('#stws_srv_next');
                if (nextEl) {
                    nextEl.textContent = data.nextRunAt ? `下次：${new Date(data.nextRunAt).toLocaleString()}` : '定时未启用';
                }
                globalThis.toastr?.success('后端插件配置已保存并更新定时任务。', 'WebDAV Sync');
            } else {
                globalThis.toastr?.error(data.error || '保存后端配置失败。', 'WebDAV Sync');
            }
        });

        $('#stws_btn_srv_test')?.addEventListener('click', async () => {
            const res = await fetch(`${SERVER_PLUGIN_BASE}/test`, {
                method: 'POST',
                headers: getJsonHeaders(),
                body: JSON.stringify({}),
            });
            const data = await res.json().catch(() => ({}));
            const el = $('#stws_report');
            if (el) {
                el.innerHTML = data.ok
                    ? `<div class="stws-ok">✓ 后端直连成功！耗时 ${data.latencyMs}ms</div>`
                    : `<div class="stws-err">✗ 后端连接失败：${escapeHtml(data.error || '未知错误')}</div>${data.suggestion ? `<div class="stws-warn">${escapeHtml(data.suggestion)}</div>` : ''}`;
                el.style.display = '';
            }
        });

        $('#stws_btn_srv_sync')?.addEventListener('click', async () => {
            setStatus('后端同步中...');
            const res = await fetch(`${SERVER_PLUGIN_BASE}/sync`, {
                method: 'POST',
                headers: getJsonHeaders(),
                body: JSON.stringify({ dryRun: false }),
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data.report) {
                renderReport(data.report, '后端同步结果');
                setStatus('后端完成');
                if (data.report.updatedLocalKeys?.length > 0) {
                    await refreshUiAfterSync(data.report.updatedLocalKeys);
                }
            } else {
                setStatus('后端失败');
                globalThis.toastr?.error(data.error || '后端同步失败。', 'WebDAV Sync');
            }
        });
    }

    resetFrontendTimer();
    return { runFrontendSync };
}
