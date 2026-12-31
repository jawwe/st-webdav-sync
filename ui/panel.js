/**
 * 3-tab settings panel UI, sync orchestration bindings, WebDAV provider presets,
 * backend health checks, update checks, and progress/report/log rendering.
 */

import {
    EXTENSION_VERSION,
    REMOTE_MANIFEST_URL,
    REPO_URL,
    WEBDAV_PRESETS,
    compareSemver,
    composeWebDavBaseUrl,
    getPresetById,
    inferProviderFromBaseUrl,
    normalizeFolderName,
} from '../core/presets.js';
import { formatBytes } from '../core/protocol.js';
import { SyncEngine } from '../core/sync-engine.js';
import {
    calibrateTrafficState,
    createDefaultTrafficState,
    formatTrafficSize,
    getTrafficSummary,
    mergeTrafficStates,
    normalizeTrafficState,
} from '../core/traffic.js';
import { manageIgnored, reviewChanges, reviewDuplicates } from './review.js';
import { mountSshInstaller } from './ssh-install.js';
import { expectBackendInstall } from './version-watch.js';
import { postBackend, resolveTransport, syncBackend } from './transport.js';
import { WebDavClient } from '../core/webdav.js';
import { IndexedDbStateStore, loadLocalPassword, saveLocalPassword } from './indexeddb-state.js';
import {
    SERVER_PLUGIN_BASE,
    StFrontendAdapter,
    detectEnvironment,
    getActiveChatKey,
    getJsonHeaders,
    getStContext,
    refreshUiAfterSync,
} from './st-adapter.js';

export const SETTINGS_KEY = 'st_webdav_sync';

export const DEFAULT_SETTINGS = {
    providerId: 'jianguoyun',
    customServerUrl: '',
    syncFolder: 'st-sync',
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
    safeDelete: true,
    minIntervalMs: 260,
    autoPullOnStartup: false,
    frontendIntervalMinutes: 0,
    jianguoyunTraffic: null,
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
 * Human-readable label for proxy mode.
 * @param {string} mode
 * @returns {string}
 */
function proxyModeLabel(mode) {
    if (mode === 'server') return '后端直连';
    if (mode === 'direct') return '直连';
    if (mode === 'custom-proxy') return '自定义代理';
    return '内置 /proxy';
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
        if (report.counts.notify || report.counts.requests) parts.push(`本机删除 ${report.counts.notify}，其他设备删除 ${report.counts.requests}`);
        if (report.counts.deleteRemote > 0 || report.counts.deleteLocal > 0) {
            parts.push(`删除标记 ${report.counts.deleteRemote + report.counts.deleteLocal}`);
        }
    } else {
        parts.push(`上传 ${report.uploadedCount}，下载 ${report.downloadedCount}，冲突 ${report.conflictCount}`);
        if (report.noticesSent || report.noticesHandled) parts.push(`发出删除通知 ${report.noticesSent}，已处理 ${report.noticesHandled}`);
        if (report.trafficUploadedBytes > 0 || report.trafficDownloadedBytes > 0) {
            parts.push(`消耗流量 ↑${formatBytes(report.trafficUploadedBytes)} / ↓${formatBytes(report.trafficDownloadedBytes)}`);
        } else if (report.uploadedRawBytes > 0) {
            const pct = Math.max(0, Math.round((1 - report.uploadedGzBytes / report.uploadedRawBytes) * 100));
            parts.push(`上传流量 ${formatBytes(report.uploadedRawBytes)} → ${formatBytes(report.uploadedGzBytes)} (省 ${pct}%)`);
        }
        if (report.uploadedRawBytes > 0 && report.trafficUploadedBytes > 0) {
            const pct = Math.max(0, Math.round((1 - report.uploadedGzBytes / report.uploadedRawBytes) * 100));
            parts.push(`Gzip 省 ${pct}%`);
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
 * Migrates legacy settings that only stored `baseUrl`.
 * @param {boolean} isTauriTavern
 * @returns {typeof DEFAULT_SETTINGS}
 */
export function loadSettings(isTauriTavern) {
    const ctx = getStContext();
    ctx.extensionSettings[SETTINGS_KEY] = ctx.extensionSettings[SETTINGS_KEY] || {};
    const store = ctx.extensionSettings[SETTINGS_KEY];

    const needsMigration = store.providerId === undefined && typeof store.baseUrl === 'string' && store.baseUrl.trim() !== '';
    if (needsMigration) {
        const inferred = inferProviderFromBaseUrl(store.baseUrl);
        store.providerId = inferred.providerId;
        store.customServerUrl = inferred.customServerUrl;
        store.syncFolder = inferred.syncFolder;
    }

    for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
        if (store[k] === undefined) store[k] = v;
    }

    // Ensure derived baseUrl stays consistent with providerId + syncFolder.
    const preset = getPresetById(store.providerId);
    const serverUrl = preset.editableUrl ? (store.customServerUrl || preset.serverUrl) : preset.serverUrl;
    store.baseUrl = composeWebDavBaseUrl(serverUrl, store.syncFolder);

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
 * @param {'direct'|'st-proxy'|'custom-proxy'} mode
 * @param {string} password
 * @returns {WebDavClient}
 */
function buildWebDavClient(settings, mode, password) {
    const ctx = getStContext();
    return new WebDavClient({
        baseUrl: settings.baseUrl,
        username: settings.username,
        password,
        proxyMode: mode,
        proxyUrl: settings.proxyUrl,
        minIntervalMs: Number(settings.minIntervalMs ?? 260),
        getExtraHeaders: () => (typeof ctx.getRequestHeaders === 'function' ? ctx.getRequestHeaders() : {}),
    });
}

/**
 * Fetch remote manifest.json to check for newer extension versions.
 * Tries direct fetch first, falling back to `/proxy/` if blocked by CORS.
 * @returns {Promise<{ ok: boolean, remoteVersion?: string, error?: string }>}
 */
async function fetchRemoteManifestVersion() {
    const url = `${REMOTE_MANIFEST_URL}?t=${Date.now()}`;
    const ctx = getStContext();

    try {
        const res = await fetch(url, { method: 'GET', cache: 'no-store' });
        if (res.ok) {
            const data = await res.json();
            if (data?.version) return { ok: true, remoteVersion: String(data.version) };
        }
    } catch {
        // Try built-in proxy fallback below.
    }

    try {
        const headers = typeof ctx.getRequestHeaders === 'function' ? { ...ctx.getRequestHeaders() } : {};
        delete headers['Content-Type'];
        delete headers['content-type'];
        const res = await fetch(`/proxy/${encodeURIComponent(url)}`, {
            method: 'GET',
            headers,
            cache: 'no-store',
        });
        if (!res.ok) {
            return { ok: false, error: `HTTP ${res.status}` };
        }
        const data = await res.json();
        if (data?.version) return { ok: true, remoteVersion: String(data.version) };
        return { ok: false, error: '远端 manifest.json 缺少 version 字段' };
    } catch (err) {
        return { ok: false, error: err?.message || String(err) };
    }
}

/**
 * Format ISO timestamp into local short text.
 * @param {string | null | undefined} iso
 * @returns {string}
 */
function formatLocalTime(iso) {
    if (!iso) return '无';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString();
}

/**
 * Mount the 3-tab extension UI panel into `#extensions_settings2` (fallback `#extensions_settings`).
 * @param {{ isTauriTavern: boolean, serverPlugin: { available: boolean, info?: any } }} initialEnv
 * @returns {Promise<{ runSync: (opts?: any) => Promise<void>, panelBusy: () => boolean }>}
 */
export async function mountPanel(initialEnv) {
    const env = { ...initialEnv, serverPlugin: { ...initialEnv.serverPlugin } };
    const settings = loadSettings(env.isTauriTavern);
    const stateStore = new IndexedDbStateStore();
    const adapter = new StFrontendAdapter();
    let isRunning = false;
    let connectionDirty = false;
    let scheduleDirty = false;
    /** @type {number | null} */
    let intervalTimer = null;

    const initialPreset = getPresetById(settings.providerId);
    const initialServerUrl = initialPreset.editableUrl
        ? (settings.customServerUrl || initialPreset.serverUrl)
        : initialPreset.serverUrl;

    const presetOptionsHtml = WEBDAV_PRESETS.map((p) => (
        `<option value="${escapeHtml(p.id)}" ${p.id === initialPreset.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
    )).join('');

    const rootHtml = `
<div id="st_webdav_sync_container" class="extension_container">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>WebDAV 聊天同步</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content stws-panel">
      <div class="stws-row stws-between">
        <span id="stws_env_badge" class="stws-badge stws-badge-web">初始化中...</span>
        <span class="stws-row stws-gap-sm">
          <span class="stws-muted">v${escapeHtml(EXTENSION_VERSION)}</span>
          <span id="stws_status_dot" class="stws-status-text">就绪</span>
        </span>
      </div>

      <div class="stws-tabs" role="tablist">
        <button class="stws-tab-btn active" type="button" data-tab="status" role="tab">运行状态</button>
        <button class="stws-tab-btn" type="button" data-tab="strategy" role="tab">同步策略</button>
        <button class="stws-tab-btn" type="button" data-tab="webdav" role="tab">WebDAV 设置</button>
      </div>

      <!-- TAB 1: Status, Backend Health, Update Check, WebDAV Status, Logs -->
      <div class="stws-tab-pane active" data-pane="status">
        <div class="stws-group">
          <div class="stws-row stws-between">
            <b>当前运行状态</b>
            <span id="stws_runtime_state" class="stws-muted">空闲，等待操作</span>
          </div>
          <div class="stws-btn-row">
            <button id="stws_btn_preview" class="menu_button" type="button">预览变更</button>
            <button id="stws_btn_sync_all" class="menu_button stws-btn-primary" type="button">全量/增量同步</button>
            <button id="stws_btn_ignored" class="menu_button" type="button">已忽略的聊天</button>
            <button id="stws_btn_cleanup" class="menu_button" type="button">清理重复聊天</button>
            <button id="stws_btn_sync_cur" class="menu_button" type="button">同步当前聊天</button>
          </div>
          <div id="stws_progress_wrap" class="stws-progress-wrap" style="display:none;">
            <div class="stws-progress-bar"><div id="stws_progress_fill" class="stws-progress-fill"></div></div>
            <div id="stws_progress_text" class="stws-muted"></div>
          </div>
          <div id="stws_report" class="stws-report" style="display:none;"></div>
        </div>

        <div class="stws-group">
          <div class="stws-check-item">
            <div class="stws-check-head">
              <b>后端运行状态</b>
              <span class="stws-row stws-gap-sm">
                <span id="stws_backend_install_tag" class="stws-install-tag stws-muted">检测中</span>
                <button id="stws_btn_check_backend" class="menu_button stws-btn-sm" type="button">检查后端</button>
              </span>
            </div>
            <div id="stws_backend_status" class="stws-check-body stws-muted" style="display:none;"></div>
            <details id="stws_ssh_install">
              <summary>SSH 安装或升级后端</summary>
              <p>在运行酒馆的服务器上执行。命令通过 Git 下载本项目 v${escapeHtml(EXTENSION_VERSION)}，自动查找酒馆，备份配置并开启服务器插件。安装和重启分别确认。</p>
              <select class="text_pole" aria-label="SSH 终端类型">
                <option value="sh">Linux / macOS / Docker / Termux</option>
                <option value="powershell">Windows PowerShell（本机 Node）</option>
              </select>
              <textarea readonly class="text_pole" rows="4" aria-label="SSH 安装命令" spellcheck="false"></textarea>
              <button type="button" class="menu_button stws-btn-primary">复制 SSH 安装命令</button>
              <div role="status" class="stws-hint"></div>
            </details>
          </div>

          <div class="stws-check-item">
            <div class="stws-check-head">
              <b>版本与更新</b>
              <span class="stws-row stws-gap-sm">
                <a class="stws-link" href="${escapeHtml(REPO_URL)}" target="_blank" rel="noopener noreferrer">GitHub</a>
                <button id="stws_btn_check_update" class="menu_button stws-btn-sm" type="button">检查更新</button>
              </span>
            </div>
            <div id="stws_update_status" class="stws-check-body stws-muted">当前版本 v${escapeHtml(EXTENSION_VERSION)}，点击「检查更新」获取最新版本。</div>
          </div>

          <div class="stws-check-item">
            <div class="stws-check-head">
              <b>WebDAV 连接情况</b>
              <span class="stws-row stws-gap-sm">
                <button id="stws_btn_test_status" class="menu_button stws-btn-sm" type="button">测试连接</button>
              </span>
            </div>
            <div id="stws_dav_summary" class="stws-check-body stws-muted"></div>
            <div id="stws_dav_status" class="stws-check-body stws-muted">尚未检测，点击「测试连接」验证 WebDAV 读写。</div>
          </div>

          <div id="stws_jgy_traffic_card" class="stws-check-item" style="display:none;">
            <div class="stws-check-head">
              <b>坚果云月度流量</b>
              <span class="stws-row stws-gap-sm">
                <span id="stws_jgy_cycle" class="stws-muted"></span>
                <button id="stws_btn_jgy_calibrate" class="menu_button stws-btn-sm" type="button">校准</button>
              </span>
            </div>
            <div class="stws-quota-list">
              <div class="stws-quota-row">
                <div class="stws-quota-bar"><div id="stws_jgy_up_fill" class="stws-quota-fill stws-quota-fill-up"></div></div>
                <div id="stws_jgy_up_text" class="stws-quota-text">上传 0.00 MB / 1.00 GB ｜ 剩余 1.00 GB</div>
              </div>
              <div class="stws-quota-row">
                <div class="stws-quota-bar"><div id="stws_jgy_down_fill" class="stws-quota-fill stws-quota-fill-down"></div></div>
                <div id="stws_jgy_down_text" class="stws-quota-text">下载 0.00 MB / 3.00 GB ｜ 剩余 3.00 GB</div>
              </div>
            </div>
            <div id="stws_jgy_cal_form" class="stws-cal-form" style="display:none;">
              <div class="stws-grid-2">
                <div>
                  <label>已用上传 (MB)</label>
                  <input id="stws_cal_up_mb" type="number" min="0" step="0.01" class="text_pole" />
                </div>
                <div>
                  <label>已用下载 (MB)</label>
                  <input id="stws_cal_down_mb" type="number" min="0" step="0.01" class="text_pole" />
                </div>
                <div>
                  <label>上传限额 (GB)</label>
                  <input id="stws_cal_up_gb" type="number" min="0.1" step="0.1" class="text_pole" />
                </div>
                <div>
                  <label>下载限额 (GB)</label>
                  <input id="stws_cal_down_gb" type="number" min="0.1" step="0.1" class="text_pole" />
                </div>
              </div>
              <div class="stws-grid-2">
                <div>
                  <label>每月重置日 (1-28)</label>
                  <input id="stws_cal_reset_day" type="number" min="1" max="28" class="text_pole" />
                </div>
                <div class="stws-row stws-cal-actions">
                  <button id="stws_btn_cal_save" class="menu_button stws-btn-sm stws-btn-primary" type="button">保存校准</button>
                  <button id="stws_btn_cal_reset" class="menu_button stws-btn-sm" type="button">重置本月</button>
                </div>
              </div>
              <div class="stws-muted">坚果云 WebDAV 无剩余流量接口，此处按同步实际流量自动累计（经 manifest 多端共享），可对照坚果云网页端校准。</div>
            </div>
          </div>
        </div>

        <div class="stws-group">
          <div class="stws-row stws-between">
            <b>运行日志</b>
            <span class="stws-row stws-gap-sm">
              <button id="stws_btn_refresh_logs" class="menu_button stws-btn-sm" type="button">刷新日志</button>
              <button id="stws_btn_clear_base" class="menu_button stws-btn-sm" type="button">清空本地基线</button>
            </span>
          </div>
          <div id="stws_logs" class="stws-logs"><div class="stws-muted">暂无同步日志</div></div>
        </div>
      </div>

      <!-- TAB 2: Sync Strategy -->
      <div class="stws-tab-pane" data-pane="strategy">
        <div class="stws-group">
          <b>同步范围</b>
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
        </div>

        <div class="stws-group">
          <b>冲突与限流策略</b>
          <div class="stws-grid-2">
            <div>
              <label>差异确认</label>
              <div class="stws-hint">手动同步前逐项选择。自动同步跳过冲突与已有冲突副本，等待手动确认。</div>
            </div>
            <div>
              <label>请求间隔 ms（防 503 限流）</label>
              <input id="stws_interval_ms" type="number" min="0" max="5000" step="20" class="text_pole" value="${escapeHtml(settings.minIntervalMs)}" />
            </div>
          </div>
          <label class="checkbox_label stws-check">
            <input id="stws_safe_delete" type="checkbox" ${settings.safeDelete ? 'checked' : ''} />
            <span>安全删除模式（不在对端静默物理删除）</span>
          </label>
        </div>

        <div class="stws-group">
          <b>网页自动同步与设备标识</b>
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
          <div>
            <label>设备标识（决定本机的忽略列表）</label>
            <div class="stws-hint">不同酒馆数据目录请使用不同标识。修改后请重新保存 WebDAV 设置，使后端定时任务使用相同标识。</div>
            <input id="stws_device_id" type="text" class="text_pole" value="${escapeHtml(settings.deviceId)}" />
          </div>
        </div>

        <div id="stws_srv_strategy_box" class="stws-group stws-server-box" style="display:none;">
          <div class="stws-row stws-between">
            <b>跨平台后端定时同步（无人值守）</b>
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
            <button id="stws_btn_srv_save" class="menu_button stws-btn-primary" type="button">保存定时策略</button>
          </div>
        </div>
        <div id="stws_srv_offline_hint" class="stws-group stws-muted">
          未检测到后端插件。纯前端模式已可正常使用；若在原版 SillyTavern 需要关掉网页也在凌晨定时同步，可安装可选的跨平台后端插件后在「运行状态」页点击「检查后端」。
        </div>
      </div>

      <!-- TAB 3: WebDAV Connection Settings -->
      <div class="stws-tab-pane" data-pane="webdav">
        <div class="stws-group">
          <div>
            <label>WebDAV 服务商预设</label>
            <select id="stws_provider_id" class="text_pole">
              ${presetOptionsHtml}
            </select>
            <div id="stws_provider_hint" class="stws-hint"></div>
          </div>

          <div>
            <label>WebDAV 服务器根地址</label>
            <input id="stws_server_url" type="text" class="text_pole" placeholder="https://dav.example.com/dav/" value="${escapeHtml(initialServerUrl)}" />
          </div>

          <div>
            <label>同步文件夹名称（需提前在网盘创建，可填子路径如 ST/sync）</label>
            <input id="stws_sync_folder" type="text" class="text_pole" placeholder="st-sync" value="${escapeHtml(settings.syncFolder)}" />
          </div>

          <div class="stws-url-preview">
            <span class="stws-muted">最终同步地址：</span>
            <code id="stws_final_url_preview"></code>
          </div>
        </div>

        <div class="stws-group">
          <div class="stws-grid-2">
            <div>
              <label>账号 / 邮箱</label>
              <input id="stws_username" type="text" class="text_pole" placeholder="your@email.com" value="${escapeHtml(settings.username)}" />
            </div>
            <div>
              <label>应用密码（第三方网盘专用）</label>
              <input id="stws_password" type="password" class="text_pole" placeholder="填写应用密码" value="${escapeHtml(getEffectivePassword(settings))}" />
            </div>
          </div>

          <label class="checkbox_label stws-check">
            <input id="stws_pwd_local" type="checkbox" ${settings.storePasswordLocalOnly ? 'checked' : ''} />
            <span>不将密码写入酒馆设置（浏览器使用本机存储）</span>
          </label>

          <div>
            <label>传输模式（解决浏览器 CORS）</label>
            <select id="stws_proxy_mode" class="text_pole">
              <option value="auto" ${settings.proxyMode === 'auto' ? 'selected' : ''}>自动（优先后端，未安装时使用 /proxy）</option>
              <option value="st-proxy" ${settings.proxyMode === 'st-proxy' ? 'selected' : ''}>内置 /proxy 代理</option>
              <option value="direct" ${settings.proxyMode === 'direct' ? 'selected' : ''}>直连 WebDAV</option>
              <option value="custom-proxy" ${settings.proxyMode === 'custom-proxy' ? 'selected' : ''}>自定义代理 URL</option>
            </select>
          </div>

          <div id="stws_custom_proxy_row" style="${settings.proxyMode === 'custom-proxy' ? '' : 'display:none;'}">
            <label>自定义代理 URL（支持 {url} 占位符）</label>
            <input id="stws_proxy_url" type="text" class="text_pole" placeholder="https://your-worker.example.com/?url={url}" value="${escapeHtml(settings.proxyUrl)}" />
          </div>

          <div id="stws_save_hint" class="stws-hint"></div>
          <div class="stws-btn-row">
            <button id="stws_btn_save" class="menu_button stws-btn-primary" type="button">保存</button>
            <button id="stws_btn_test" class="menu_button" type="button">测试连接</button>
          </div>
          <div id="stws_dav_test_feedback" class="stws-report" style="display:none;"></div>
        </div>
      </div>
    </div>
  </div>
</div>`;

    const container = document.querySelector('#extensions_settings2') || document.querySelector('#extensions_settings');
    if (!container) {
        console.warn('[WebDAV Sync] Extensions settings container not found.');
        return { runSync: async () => {}, panelBusy: () => false };
    }
    container.insertAdjacentHTML('beforeend', rootHtml);

    const $ = (sel) => /** @type {HTMLElement | null} */ (document.querySelector(sel));
    const $val = (sel) => /** @type {HTMLInputElement | HTMLSelectElement} */ (document.querySelector(sel));

    const switchTab = (tabId) => {
        document.querySelectorAll('#st_webdav_sync_container .stws-tab-btn').forEach((btn) => {
            btn.classList.toggle('active', btn.getAttribute('data-tab') === tabId);
        });
        document.querySelectorAll('#st_webdav_sync_container .stws-tab-pane').forEach((pane) => {
            pane.classList.toggle('active', pane.getAttribute('data-pane') === tabId);
        });
    };

    document.querySelectorAll('#st_webdav_sync_container .stws-tab-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
            const tabId = btn.getAttribute('data-tab');
            if (tabId) switchTab(tabId);
        });
    });

    const syncProviderUi = (applyPresetDefaultUrl = false) => {
        const providerId = $val('#stws_provider_id').value;
        const preset = getPresetById(providerId);
        const serverInput = /** @type {HTMLInputElement} */ ($('#stws_server_url'));
        const hintEl = $('#stws_provider_hint');

        if (!preset.editableUrl) {
            serverInput.value = preset.serverUrl;
            serverInput.readOnly = true;
            serverInput.classList.add('stws-readonly');
        } else {
            serverInput.readOnly = false;
            serverInput.classList.remove('stws-readonly');
            if (applyPresetDefaultUrl) {
                serverInput.value = preset.id === 'custom' ? (settings.customServerUrl || '') : preset.serverUrl;
            }
        }

        if (hintEl) {
            hintEl.textContent = `${preset.hint}（建议请求间隔：${preset.recommendedIntervalMs}ms）`;
        }
    };

    const renderJianguoyunTraffic = () => {
        const card = $('#stws_jgy_traffic_card');
        if (!card) return;
        const isJgy = settings.providerId === 'jianguoyun';
        card.style.display = isJgy ? '' : 'none';
        if (!isJgy) return;

        const summary = getTrafficSummary(settings.jianguoyunTraffic);
        settings.jianguoyunTraffic = {
            cycleKey: summary.cycleKey,
            resetDay: summary.resetDay,
            uploadLimitBytes: summary.uploadLimitBytes,
            downloadLimitBytes: summary.downloadLimitBytes,
            uploadedBytes: summary.uploadedBytes,
            downloadedBytes: summary.downloadedBytes,
            updatedAt: summary.updatedAt,
            calibratedAt: summary.calibratedAt,
        };

        const cycleEl = $('#stws_jgy_cycle');
        if (cycleEl) cycleEl.textContent = `${summary.cycleKey} 起`;

        const applyBar = (fillSel, textSel, label, used, limit, remaining, pct) => {
            const fill = $(fillSel);
            if (fill) {
                fill.style.width = `${pct.toFixed(2)}%`;
                fill.classList.remove('stws-quota-warn', 'stws-quota-danger');
                if (pct >= 95) fill.classList.add('stws-quota-danger');
                else if (pct >= 80) fill.classList.add('stws-quota-warn');
            }
            const textEl = $(textSel);
            if (textEl) {
                textEl.textContent = `${label} ${formatTrafficSize(used)} / ${formatTrafficSize(limit)} ｜ 剩余 ${formatTrafficSize(remaining)}`;
            }
        };

        applyBar(
            '#stws_jgy_up_fill',
            '#stws_jgy_up_text',
            '上传',
            summary.uploadedBytes,
            summary.uploadLimitBytes,
            summary.remainingUploadBytes,
            summary.uploadPct
        );
        applyBar(
            '#stws_jgy_down_fill',
            '#stws_jgy_down_text',
            '下载',
            summary.downloadedBytes,
            summary.downloadLimitBytes,
            summary.remainingDownloadBytes,
            summary.downloadPct
        );
    };

    const hydrateCalibrationInputs = () => {
        const summary = getTrafficSummary(settings.jianguoyunTraffic);
        const setInput = (sel, val) => {
            const el = /** @type {HTMLInputElement | null} */ ($(sel));
            if (el) el.value = String(val);
        };
        setInput('#stws_cal_up_mb', (summary.uploadedBytes / (1024 * 1024)).toFixed(2));
        setInput('#stws_cal_down_mb', (summary.downloadedBytes / (1024 * 1024)).toFixed(2));
        setInput('#stws_cal_up_gb', Number((summary.uploadLimitBytes / (1024 * 1024 * 1024)).toFixed(2)));
        setInput('#stws_cal_down_gb', Number((summary.downloadLimitBytes / (1024 * 1024 * 1024)).toFixed(2)));
        setInput('#stws_cal_reset_day', summary.resetDay);
    };

    const persistMergedTraffic = (incoming) => {
        if (!incoming || settings.providerId !== 'jianguoyun') return;
        settings.jianguoyunTraffic = mergeTrafficStates(settings.jianguoyunTraffic, incoming);
        renderJianguoyunTraffic();
        getStContext().saveSettingsDebounced?.();
    };

    const updateDerivedUrlPreview = () => {
        const preset = getPresetById($val('#stws_provider_id').value);
        const serverUrl = preset.editableUrl ? $val('#stws_server_url').value.trim() : preset.serverUrl;
        const folder = $val('#stws_sync_folder').value;
        const fullUrl = composeWebDavBaseUrl(serverUrl, folder);

        const previewEl = $('#stws_final_url_preview');
        if (previewEl) {
            previewEl.textContent = fullUrl || '（请填写服务器地址）';
        }
        const draftMode = $val('#stws_proxy_mode').value;
        const mode = resolveTransport(draftMode, env.serverPlugin);
        const proxyRow = $('#stws_custom_proxy_row');
        if (proxyRow) proxyRow.style.display = draftMode === 'custom-proxy' ? '' : 'none';
        const hint = $('#stws_save_hint');
        if (hint) hint.textContent = mode === 'server'
            ? '保存后，后端插件也会在服务器上保存账号和应用密码。测试连接不会保存更改。'
            : `当前使用${proxyModeLabel(mode)}。保存仅更新前端配置。`;
        const summaryEl = $('#stws_dav_summary');
        if (summaryEl) {
            const savedMode = resolveTransport(settings.proxyMode, env.serverPlugin);
            summaryEl.textContent = `目标：${settings.baseUrl || '未配置'} ｜ 传输：${proxyModeLabel(savedMode)}`;
        }
        renderJianguoyunTraffic();
    };

    const readConnection = () => {
        const preset = getPresetById($val('#stws_provider_id').value);
        const customServerUrl = preset.editableUrl ? $val('#stws_server_url').value.trim() : settings.customServerUrl;
        const syncFolder = normalizeFolderName($val('#stws_sync_folder').value);
        return {
            providerId: preset.id, customServerUrl, syncFolder,
            baseUrl: composeWebDavBaseUrl(preset.editableUrl ? customServerUrl : preset.serverUrl, syncFolder),
            username: $val('#stws_username').value.trim(),
            password: $val('#stws_password').value,
            storePasswordLocalOnly: /** @type {HTMLInputElement} */ ($('#stws_pwd_local')).checked,
            proxyMode: $val('#stws_proxy_mode').value,
            proxyUrl: $val('#stws_proxy_url').value.trim(),
        };
    };

    const saveStrategy = () => {
        settings.deviceId = $val('#stws_device_id').value.trim() || makeDefaultDeviceId(env.isTauriTavern);
        settings.includeCharacters = /** @type {HTMLInputElement} */ ($('#stws_inc_chars')).checked;
        settings.includeChats = /** @type {HTMLInputElement} */ ($('#stws_inc_chats')).checked;
        settings.includeGroups = /** @type {HTMLInputElement} */ ($('#stws_inc_groups')).checked;
        settings.includeWorlds = /** @type {HTMLInputElement} */ ($('#stws_inc_worlds')).checked;
        settings.safeDelete = /** @type {HTMLInputElement} */ ($('#stws_safe_delete')).checked;
        settings.minIntervalMs = Math.max(0, Number($val('#stws_interval_ms').value || 260));
        settings.autoPullOnStartup = /** @type {HTMLInputElement} */ ($('#stws_auto_pull')).checked;
        settings.frontendIntervalMinutes = Math.max(0, Number($val('#stws_fe_interval').value || 0));

        getStContext().saveSettingsDebounced?.();
        resetFrontendTimer();
    };

    const setStatus = (dotText, runtimeText = '') => {
        const dot = $('#stws_status_dot');
        if (dot) dot.textContent = dotText;
        const rt = $('#stws_runtime_state');
        if (rt && runtimeText) rt.textContent = runtimeText;
    };

    const setProgress = (visible, pct = 0, text = '') => {
        const wrap = $('#stws_progress_wrap');
        const fill = $('#stws_progress_fill');
        const label = $('#stws_progress_text');
        if (wrap) wrap.style.display = visible ? '' : 'none';
        if (fill) fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
        if (label) label.textContent = text;
    };

    const renderEnvVisibility = () => {
        const badge = $('#stws_env_badge');
        if (badge) {
            badge.classList.remove('stws-badge-server', 'stws-badge-tauri', 'stws-badge-web');
            if (env.isTauriTavern) {
                badge.textContent = 'TauriTavern（前端 + /proxy 代理）';
                badge.classList.add('stws-badge-tauri');
            } else if (env.serverPlugin.available) {
                badge.textContent = 'SillyTavern（已联动跨平台后端插件 ✓）';
                badge.classList.add('stws-badge-server');
            } else {
                badge.textContent = 'SillyTavern（纯前端模式）';
                badge.classList.add('stws-badge-web');
            }
        }

        const showServer = env.serverPlugin.available;
        const toggleDisplay = (sel, show) => {
            const el = $(sel);
            if (el) el.style.display = show ? '' : 'none';
        };
        toggleDisplay('#stws_srv_strategy_box', showServer);
        toggleDisplay('#stws_ssh_install', !env.isTauriTavern);
        toggleDisplay('#stws_srv_offline_hint', !showServer);
    };

    const renderReport = (report, title = '') => {
        const el = $('#stws_report');
        if (!el) return;
        const lines = [];
        if (title) lines.push(`<div class="stws-report-title">${escapeHtml(title)}</div>`);
        lines.push(`<div>${escapeHtml(formatReportSummary(report))}</div>`);
        if (report.pendingReview) lines.push(`<div class="stws-warn">${report.pendingReview} 项待确认，请点击手动同步查看。</div>`);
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

    const refreshLogs = async () => {
        const el = $('#stws_logs');
        if (!el) return;
        /** @type {Array<{ ts: number, text: string }>} */
        const combined = [];

        if (env.serverPlugin.available) {
            try {
                const res = await fetch(`${SERVER_PLUGIN_BASE}/logs`, { headers: getJsonHeaders() });
                if (res.ok) {
                    const data = await res.json();
                    for (const item of data.logs || []) {
                        const rawTime = item.finishedAt || item.loggedAt || '';
                        combined.push({
                            ts: Date.parse(rawTime) || 0,
                            text: `[后端] ${formatLocalTime(rawTime)} — ${item.summary || ''}`,
                        });
                    }
                }
            } catch {
                // Ignore server log fetch failure.
            }
        }

        const feLogs = await stateStore.getLogs();
        for (const item of feLogs.slice(-20)) {
            const rawTime = item.finishedAt || item.loggedAt || '';
            combined.push({
                ts: Date.parse(rawTime) || 0,
                text: `[前端] ${formatLocalTime(rawTime)} — ${item.summary || ''}`,
            });
        }

        combined.sort((a, b) => b.ts - a.ts);
        const top = combined.slice(0, 30);
        el.innerHTML = top.length > 0
            ? top.map((l) => `<div>${escapeHtml(l.text)}</div>`).join('')
            : '<div class="stws-muted">暂无同步日志</div>';
    };

    const renderBackendInstallTag = () => {
        const tagEl = $('#stws_backend_install_tag');
        if (!tagEl) return;
        tagEl.classList.remove('stws-ok', 'stws-tag-tauri', 'stws-muted');
        if (env.isTauriTavern) {
            tagEl.textContent = 'TT无需安装';
            tagEl.classList.add('stws-tag-tauri');
        } else if (env.serverPlugin.available) {
            tagEl.textContent = '已安装';
            tagEl.classList.add('stws-ok');
        } else {
            tagEl.textContent = '未安装';
            tagEl.classList.add('stws-muted');
        }
    };

    const refreshBackendStatus = async (reprobe = false, showDetails = false) => {
        const statusEl = $('#stws_backend_status');
        const shouldDisplay = Boolean(showDetails || (statusEl && statusEl.style.display !== 'none'));
        if (reprobe) {
            if (statusEl && shouldDisplay) {
                statusEl.style.display = '';
                statusEl.innerHTML = '<span class="stws-muted">正在检查后端插件...</span>';
            }
            const detected = await detectEnvironment();
            env.isTauriTavern = detected.isTauriTavern;
            env.serverPlugin = detected.serverPlugin;
            renderEnvVisibility();
            updateDerivedUrlPreview();
        }

        renderBackendInstallTag();

        if (!env.serverPlugin.available) {
            if (statusEl && shouldDisplay) {
                statusEl.style.display = '';
                statusEl.innerHTML = env.isTauriTavern
                    ? '<span class="stws-muted">TauriTavern 原生环境无需 Node 后端插件，直接走内置 /proxy 代理运行。</span>'
                    : '<span class="stws-muted">未检测到后端插件（当前为纯前端模式）。如需关闭网页定时同步，请开启 enableServerPlugins 并安装后端插件。</span>';
            }
            return;
        }

        try {
            const [cfgRes, stRes] = await Promise.all([
                fetch(`${SERVER_PLUGIN_BASE}/config`, { headers: getJsonHeaders() }),
                fetch(`${SERVER_PLUGIN_BASE}/status`, { headers: getJsonHeaders() }),
            ]);
            const cfgData = cfgRes.ok ? await cfgRes.json() : {};
            const stData = stRes.ok ? await stRes.json() : {};
            const cfg = cfgData.config || {};
            const info = env.serverPlugin.info || {};
            const updateLabel = {
                current: '启动时已检查更新', updated: '启动时已更新', offline: '更新检查失败，使用本地版本',
                disabled: '自动更新已关闭', fallback: '新版本加载失败，已回退',
            }[info.updateStatus] || '手动安装';

            const enabledEl = /** @type {HTMLInputElement | null} */ ($('#stws_srv_enabled'));
            if (enabledEl) enabledEl.checked = Boolean(cfg.scheduleEnabled);
            const timeEl = /** @type {HTMLInputElement | null} */ ($('#stws_srv_time'));
            if (timeEl && cfg.scheduleTime) timeEl.value = cfg.scheduleTime;
            const nextEl = $('#stws_srv_next');
            const nextText = cfgData.nextRunAt ? `下次：${formatLocalTime(cfgData.nextRunAt)}` : '定时未启用';
            if (nextEl) nextEl.textContent = nextText;

            if (stData.traffic) {
                persistMergedTraffic(stData.traffic);
            }

            if (statusEl && shouldDisplay) {
                statusEl.style.display = '';
                const stateLabel = stData.running ? '同步运行中' : '在线空闲';
                const schedLabel = cfg.scheduleEnabled ? `每日 ${escapeHtml(cfg.scheduleTime || '05:00')}（${escapeHtml(nextText)}）` : '未开启定时';
                const lastLabel = stData.lastSyncAt ? formatLocalTime(stData.lastSyncAt) : '无';
                const verLabel = info.version ? `v${escapeHtml(info.version)}` : '';
                const platLabel = info.platform ? escapeHtml(info.platform) : '';
                statusEl.innerHTML = `<div class="stws-ok">✓ 后端已连接 ${verLabel} ${platLabel ? `(${platLabel})` : ''} · ${stateLabel} · ${updateLabel}</div>`
                    + `<div class="stws-muted">定时任务：${schedLabel} ｜ 上次同步：${escapeHtml(lastLabel)}</div>`;
            }
        } catch (err) {
            if (statusEl && shouldDisplay) {
                statusEl.style.display = '';
                statusEl.innerHTML = `<div class="stws-err">✗ 获取后端状态失败：${escapeHtml(err?.message || err)}</div>`;
            }
        }
    };

    const syncOptions = () => ({
        deviceId: settings.deviceId,
        includeCharacters: settings.includeCharacters,
        includeChats: settings.includeChats,
        includeGroups: settings.includeGroups,
        includeWorlds: settings.includeWorlds,
        safeDelete: settings.safeDelete,
        minIntervalMs: settings.minIntervalMs,
    });

    const serverSettings = (connection, password) => ({
        ...syncOptions(), baseUrl: connection.baseUrl, username: connection.username, password,
    });

    const saveConnection = async () => {
        const draft = readConnection();
        const button = /** @type {HTMLButtonElement} */ ($('#stws_btn_save'));
        button.disabled = true;
        try {
            if (!/^https?:\/\//i.test(draft.baseUrl) || !new URL(draft.baseUrl).hostname) {
                throw new Error('请填写有效的 WebDAV 地址。');
            }
            const mode = resolveTransport(draft.proxyMode, env.serverPlugin);
            if (mode === 'server') {
                const data = await postBackend('config', serverSettings(draft, draft.password));
                if (!data.ok) throw new Error(data.error || '后端配置保存失败');
            }
            saveLocalPassword(draft.storePasswordLocalOnly ? draft.password : '');
            connectionDirty = JSON.stringify(readConnection()) !== JSON.stringify(draft);
            Object.assign(settings, draft, { password: draft.storePasswordLocalOnly ? '' : draft.password });
            getStContext().saveSettingsDebounced?.();
            updateDerivedUrlPreview();
            globalThis.toastr?.success(`WebDAV 设置已保存（${proxyModeLabel(mode)}）`, 'WebDAV Sync');
        } catch (err) {
            globalThis.toastr?.error(err.message, 'WebDAV Sync');
        } finally {
            button.disabled = false;
        }
    };

    const saveSchedule = async () => {
        try {
            const data = await postBackend('config', {
                ...syncOptions(),
                scheduleEnabled: /** @type {HTMLInputElement} */ ($('#stws_srv_enabled')).checked,
                scheduleTime: $val('#stws_srv_time').value || '05:00',
            });
            if (!data.ok) throw new Error(data.error || '定时策略保存失败');
            scheduleDirty = false;
            await refreshBackendStatus(false, false);
            globalThis.toastr?.success('定时策略已保存。', 'WebDAV Sync');
        } catch (err) {
            globalThis.toastr?.error(err.message, 'WebDAV Sync');
        }
    };

    const runConnectionTest = async (draft = false) => {
        const connection = draft ? { ...settings, ...readConnection() } : settings;
        const password = draft ? connection.password : getEffectivePassword(settings);
        const mode = resolveTransport(connection.proxyMode, env.serverPlugin);
        const useServer = mode === 'server';
        const statusEl = $('#stws_dav_status');
        const feedbackEl = $('#stws_dav_test_feedback');
        if (!connection.baseUrl) {
            const msg = '请先选择 WebDAV 服务商并填写有效的服务器地址。';
            if (statusEl) statusEl.innerHTML = `<div class="stws-warn">${escapeHtml(msg)}</div>`;
            if (feedbackEl) {
                feedbackEl.innerHTML = `<div class="stws-warn">${escapeHtml(msg)}</div>`;
                feedbackEl.style.display = '';
            }
            return;
        }

        const label = useServer ? '后端直连测试中...' : '前端测试连接中...';
        setStatus('测试中...', label);
        if (statusEl) statusEl.innerHTML = `<span class="stws-muted">${label}（MKCOL / PUT / GET / DELETE）</span>`;
        if (feedbackEl) {
            feedbackEl.innerHTML = `<div class="stws-muted">${label}（MKCOL / PUT / GET / DELETE）</div>`;
            feedbackEl.style.display = '';
        }

        let res;
        if (useServer) {
            try {
                res = await postBackend('test', serverSettings(connection, password));
            } catch (err) {
                res = { ok: false, error: err?.message || String(err) };
            }
        } else {
            const client = buildWebDavClient(connection, mode, password);
            res = await client.testConnection();
        }

        const nowLabel = new Date().toLocaleTimeString();
        const html = res.ok
            ? `<div class="stws-ok">✓ ${useServer ? '后端直连' : '连接'}成功（${nowLabel}）· 耗时 ${res.latencyMs}ms · MKCOL：${res.mkcolSupported ? '支持' : '不支持（自动降级）'}</div>`
            : `<div class="stws-err">✗ ${useServer ? '后端' : ''}连接失败（${nowLabel}）：${escapeHtml(res.error || '未知错误')}</div>${res.suggestion ? `<div class="stws-warn">${escapeHtml(res.suggestion)}</div>` : ''}`;

        if (statusEl) statusEl.innerHTML = html;
        if (feedbackEl) {
            feedbackEl.innerHTML = html;
            feedbackEl.style.display = '';
        }
        setStatus(res.ok ? '连接正常' : '连接失败', res.ok ? 'WebDAV 连接正常' : 'WebDAV 连接异常');
    };

    const runCheckUpdate = async () => {
        const el = $('#stws_update_status');
        if (el) el.innerHTML = '<span class="stws-muted">正在检查 GitHub 最新版本...</span>';
        const res = await fetchRemoteManifestVersion();
        if (!el) return;
        if (!res.ok) {
            el.innerHTML = `<div class="stws-warn">检查更新失败：${escapeHtml(res.error || '网络不可达')}（可点击右上角 GitHub 查看）</div>`;
            return;
        }
        const cmp = compareSemver(EXTENSION_VERSION, res.remoteVersion || '0.0.0');
        if (cmp < 0) {
            el.innerHTML = `<div class="stws-warn">发现新版本：v${escapeHtml(res.remoteVersion)}（当前 v${escapeHtml(EXTENSION_VERSION)}）。请在酒馆「扩展」面板点击更新扩展。</div>`;
        } else {
            el.innerHTML = `<div class="stws-ok">✓ 已是最新版本（当前 v${escapeHtml(EXTENSION_VERSION)}，远端 v${escapeHtml(res.remoteVersion)}）</div>`;
        }
    };

    const runSync = async ({ dryRun = false, filterKeys = null, pullOnly = false, automatic = false, cleanup = false, ignored = false } = {}) => {
        if (isRunning) {
            globalThis.toastr?.warning('同步正在进行中，请稍候。', 'WebDAV Sync');
            return;
        }
        if (!settings.baseUrl) {
            globalThis.toastr?.error('请先在「WebDAV 设置」页填写有效的地址。', 'WebDAV Sync');
            switchTab('webdav');
            return;
        }

        isRunning = true;
        setStatus(dryRun ? '预览中...' : '同步中...', dryRun ? '正在计算变更预览...' : '正在扫描待同步文件...');
        setProgress(true, 10, '正在连接 WebDAV...');
        try {
            const mode = resolveTransport(settings.proxyMode, env.serverPlugin);
            const password = getEffectivePassword(settings);
            const interactive = !automatic && !pullOnly;
            const isJgy = settings.providerId === 'jianguoyun';
            let execute, clean, manage;
            if (mode === 'server') {
                setProgress(true, 15, '正在通过后端直连 WebDAV...');
                const connection = serverSettings(settings, password);
                execute = options => syncBackend(env.serverPlugin, connection, options);
                if (!env.serverPlugin.info?.deviceDeletion) throw new Error('请更新后端至 0.7.0 或更高版本并重启酒馆。');
                manage = async choices => {
                    const data = await postBackend('ignored', { operation: choices ? 'restore' : 'list', choices, settings: connection });
                    if (!data.ok || !data.report) throw new Error(data.error || '管理忽略记录失败');
                    return data.report;
                };
                clean = async choices => {
                    if (!env.serverPlugin.info?.cleanupChats) throw new Error('请先更新后端至 0.6.0 或更高版本并重启酒馆。');
                    const data = await postBackend('cleanup', { operation: choices ? 'apply' : 'scan', choices, settings: connection });
                    if (!data.ok || !data.report) throw new Error(data.error || '清理请求失败');
                    return data.report;
                };
            } else {
                const webdav = buildWebDavClient(settings, mode, password);
                const engine = new SyncEngine({
                    webdav,
                    localAdapter: adapter,
                    stateStore,
                    options: {
                        ...syncOptions(),
                        trafficState: isJgy ? normalizeTrafficState(settings.jianguoyunTraffic) : null,
                        onProgress: ({ phase, current, total, counts, message }) => {
                            if (phase === 'scan') {
                                setProgress(true, 12, message);
                                return;
                            }
                            if (phase === 'planned') {
                                if (!dryRun && total > 0 && counts) {
                                    const detail = `上传 ${counts.push}，下载 ${counts.pull}${counts.conflict ? `，冲突 ${counts.conflict}` : ''}`;
                                    globalThis.toastr?.info(`开始同步：预计同步 ${total} 个文件（${detail}）`, 'WebDAV Sync');
                                }
                                setProgress(true, total > 0 ? 18 : 100, total > 0 ? `预计同步 ${total} 个文件` : '已是最新，无需同步');
                                return;
                            }
                            // Never pop toast per file; update only the inline progress bar.
                            const pct = total > 0 ? Math.round((current / total) * 80) + 18 : 50;
                            setProgress(true, pct, `同步进度：${current} / ${total}`);
                        },
                    },
                });
                execute = options => engine.sync(options);
                clean = choices => engine.cleanupChats(choices);
                manage = choices => engine.ignoredChats(choices);
            }
            const rememberTraffic = report => {
                if (!isJgy || !report.traffic) return;
                settings.jianguoyunTraffic = report.traffic;
                renderJianguoyunTraffic();
                getStContext().saveSettingsDebounced?.();
            };
            const run = async options => {
                const report = await execute(options);
                rememberTraffic(report);
                return report;
            };
            if (ignored) {
                setStatus('读取中', '正在读取本机忽略记录…');
                const data = await manage();
                setProgress(false);
                setStatus('已读取', `本设备已忽略 ${data.rows.length} 份聊天`);
                const choices = await manageIgnored(data);
                if (choices) {
                    const { restored } = await manage(choices);
                    const msg = `已恢复 ${restored} 项，下次同步将重新比对。`;
                    setStatus('已恢复', msg);
                    globalThis.toastr?.success(msg, 'WebDAV Sync');
                }
                return;
            }
            if (cleanup) {
                setStatus('扫描中', '正在比对本地和云端的单聊内容，可能需要下载云端聊天。');
                setProgress(true, 15, '正在扫描重复聊天…');
                const scan = await clean();
                rememberTraffic(scan);
                setProgress(false);
                if (!scan.groups.length) {
                    setStatus('扫描完成', '没有找到可合并的重复单聊。');
                    globalThis.toastr?.info('未发现重复单聊。', 'WebDAV Sync');
                    return;
                }
                setStatus('待确认', `发现 ${scan.groups.length} 组重复单聊`);
                const active = getActiveChatKey();
                const choices = await reviewDuplicates(scan.groups, active);
                if (!choices) {
                    setStatus('已取消', '未清理任何聊天。');
                    return;
                }
                if (active !== getActiveChatKey()) throw new Error('当前聊天已切换，请重新扫描。');
                setStatus('清理中', '正在重新核对并清理已选记录…');
                setProgress(true, 50, '正在校验保留版本…');
                const result = await clean(choices);
                rememberTraffic(result);
                const message = [result.summary, ...result.errors.map(e => e.message)].join('\n');
                const area = $('#stws_report');
                if (area) { area.textContent = message; area.style.display = ''; }
                setStatus(result.errors.length ? '部分完成' : '已完成', result.summary);
                if (result.errors.length) globalThis.toastr?.warning('部分文件未清理，请检查清单。', 'WebDAV Sync');
                else globalThis.toastr?.success(result.summary, 'WebDAV Sync');
                await refreshLogs();
                return;
            }
            let report;
            if (interactive) {
                const preview = await run({ dryRun: true, filterKeys });
                renderReport(preview, '差异清单');
                if (!preview.actions.length) {
                    setStatus('已是最新', '没有需要同步的变更');
                    return;
                }
                setProgress(false);
                setStatus('待确认', '请选择需要保留的版本');
                const decisions = await reviewChanges(preview.actions, async key => {
                    const result = await run({ dryRun: true, filterKeys: [key], inspect: true });
                    return result.actions[0];
                }, getActiveChatKey());
                if (!decisions) {
                    setStatus('未执行', '已关闭差异清单，未同步任何记录');
                    return;
                }
                if (decisions.some(d => d.choice === 'follow' && d.key === getActiveChatKey())) throw new Error('请先切换到其他聊天再跟随删除。');
                dryRun = false;
                setStatus('同步中...', '正在核对并同步所选记录...');
                setProgress(true, 10, '正在重新核对差异...');
                report = await run({ filterKeys, decisions });
            } else {
                report = await run({ filterKeys, pullOnly });
            }

            let reloadedChat = false;
            if (!dryRun && report.updatedLocalKeys.length > 0) {
                const reloaded = await refreshUiAfterSync(report.updatedLocalKeys);
                reloadedChat = reloaded.reloadedChat;
            }
            renderReport(report, dryRun ? '变更预览' : (report.partial ? '部分同步完成（已保存断点）' : '同步完成'));
            setStatus(report.errors.length > 0 ? '有错误' : '完成', `上次操作：${new Date().toLocaleTimeString()}`);
            if (!dryRun) {
                const trafficText = `消耗流量 ↑${formatBytes(report.trafficUploadedBytes || 0)} / ↓${formatBytes(report.trafficDownloadedBytes || 0)}`;
                const transferred = report.uploadedCount + report.downloadedCount + report.conflictCount;
                if (report.pendingReview && !report.errors.length && !report.rateLimited) {
                    const message = report.counts.requests
                        ? `其他设备删除了 ${report.counts.requests} 份聊天，请手动同步查看删除通知。`
                        : `已跳过 ${report.pendingReview} 项，请手动同步查看差异清单。`;
                    setStatus('待确认', message);
                    globalThis.toastr?.warning(message, 'WebDAV Sync');
                } else if (report.rateLimited) {
                    globalThis.toastr?.warning(`同步中断（已保存断点，剩余 ${report.remainingCount} 项），${trafficText}`, 'WebDAV Sync');
                } else if (report.errors.length > 0 && transferred === 0) {
                    globalThis.toastr?.error(`同步失败：${report.errors[0].message}（${trafficText}）`, 'WebDAV Sync');
                } else if (report.noticesSent || report.noticesHandled) {
                    globalThis.toastr?.success(`已发送 ${report.noticesSent} 条删除通知，处理 ${report.noticesHandled} 条。可在「已忽略的聊天」恢复同步。`, 'WebDAV Sync');
                } else if (transferred === 0) {
                    globalThis.toastr?.success(`同步完成：已是最新，${trafficText}`, 'WebDAV Sync');
                } else {
                    const summaryCounts = `上传 ${report.uploadedCount} 个、下载 ${report.downloadedCount} 个${report.conflictCount ? `、冲突 ${report.conflictCount} 个` : ''}`;
                    globalThis.toastr?.success(`同步完成：${summaryCounts}，${trafficText}${reloadedChat ? '（已刷新当前聊天）' : ''}`, 'WebDAV Sync');
                }
                await refreshLogs();
            }
        } catch (err) {
            if (cleanup) {
                setStatus('清理中止', err.message);
                const area = $('#stws_report');
                if (area) { area.textContent = err.message; area.style.display = ''; }
                globalThis.toastr?.error('清理中止，请查看运行状态并重新扫描。', 'WebDAV Sync');
                return;
            }
            setStatus('失败', '最近一次同步失败');
            renderReport({
                errors: [{ message: err?.message || String(err) }],
                dryRun: false,
                uploadedCount: 0,
                downloadedCount: 0,
                conflictCount: 0,
                uploadedRawBytes: 0,
                uploadedGzBytes: 0,
                downloadedRawBytes: 0,
                downloadedGzBytes: 0,
            }, '同步失败');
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
                if (!isRunning) runSync({ automatic: true });
            }, mins * 60 * 1000);
        }
    };

    $('#st_webdav_sync_container [data-pane="webdav"]')?.addEventListener('input', () => { connectionDirty = true; });
    $('#stws_srv_strategy_box')?.addEventListener('input', () => { scheduleDirty = true; });

    // Provider preset change handler
    $('#stws_provider_id')?.addEventListener('change', () => {
        syncProviderUi(true);
        updateDerivedUrlPreview();
    });

    // Live URL preview on typing server URL or sync folder
    $('#stws_server_url')?.addEventListener('input', updateDerivedUrlPreview);
    $('#stws_sync_folder')?.addEventListener('input', updateDerivedUrlPreview);

    $('#stws_proxy_mode')?.addEventListener('change', updateDerivedUrlPreview);

    // Only strategy fields auto-save.
    const inputSelectors = [
        '#stws_device_id',
        '#stws_inc_chars', '#stws_inc_chats', '#stws_inc_groups', '#stws_inc_worlds',
        '#stws_interval_ms', '#stws_safe_delete',
        '#stws_auto_pull', '#stws_fe_interval',
    ];
    for (const sel of inputSelectors) {
        $(sel)?.addEventListener('change', saveStrategy);
    }

    // Tab 1 buttons
    mountSshInstaller($('#stws_ssh_install'), expectBackendInstall);
    $('#stws_btn_ignored')?.addEventListener('click', () => runSync({ ignored: true }));
    $('#stws_btn_cleanup')?.addEventListener('click', () => runSync({ cleanup: true }));
    $('#stws_btn_preview')?.addEventListener('click', () => runSync({ dryRun: true }));
    $('#stws_btn_sync_all')?.addEventListener('click', () => runSync({ dryRun: false }));
    $('#stws_btn_sync_cur')?.addEventListener('click', () => {
        const activeKey = getActiveChatKey();
        if (!activeKey) {
            globalThis.toastr?.info('当前没有打开的聊天。', 'WebDAV Sync');
            return;
        }
        runSync({ dryRun: false, filterKeys: [activeKey] });
    });
    // Jianguoyun calibration drawer bindings
    $('#stws_btn_jgy_calibrate')?.addEventListener('click', () => {
        const form = $('#stws_jgy_cal_form');
        if (!form) return;
        const willOpen = form.style.display === 'none';
        if (willOpen) hydrateCalibrationInputs();
        form.style.display = willOpen ? '' : 'none';
    });

    const syncCalibrationToServer = async () => {
        if (!env.serverPlugin.available) return;
        try {
            await fetch(`${SERVER_PLUGIN_BASE}/traffic`, {
                method: 'POST',
                headers: getJsonHeaders(),
                body: JSON.stringify({ traffic: settings.jianguoyunTraffic }),
            });
        } catch {
            // Ignore server sync failure when calibrating frontend.
        }
    };

    $('#stws_btn_cal_save')?.addEventListener('click', async () => {
        settings.jianguoyunTraffic = calibrateTrafficState(settings.jianguoyunTraffic, {
            uploadedMb: Number($val('#stws_cal_up_mb').value),
            downloadedMb: Number($val('#stws_cal_down_mb').value),
            uploadLimitGb: Number($val('#stws_cal_up_gb').value),
            downloadLimitGb: Number($val('#stws_cal_down_gb').value),
            resetDay: Number($val('#stws_cal_reset_day').value),
        });
        renderJianguoyunTraffic();
        getStContext().saveSettingsDebounced?.();
        await syncCalibrationToServer();
        const form = $('#stws_jgy_cal_form');
        if (form) form.style.display = 'none';
        globalThis.toastr?.success('坚果云流量校准已保存。', 'WebDAV Sync');
    });

    $('#stws_btn_cal_reset')?.addEventListener('click', async () => {
        const rd = Number($val('#stws_cal_reset_day').value || 1);
        settings.jianguoyunTraffic = calibrateTrafficState(createDefaultTrafficState(new Date(), rd), {
            uploadedMb: 0,
            downloadedMb: 0,
            uploadLimitGb: Number($val('#stws_cal_up_gb').value || 1),
            downloadLimitGb: Number($val('#stws_cal_down_gb').value || 3),
            resetDay: rd,
        });
        renderJianguoyunTraffic();
        getStContext().saveSettingsDebounced?.();
        await syncCalibrationToServer();
        hydrateCalibrationInputs();
        globalThis.toastr?.info('已重置本月流量统计。', 'WebDAV Sync');
    });

    $('#stws_btn_check_backend')?.addEventListener('click', () => refreshBackendStatus(true, true));
    $('#stws_btn_check_update')?.addEventListener('click', runCheckUpdate);
    $('#stws_btn_test_status')?.addEventListener('click', () => runConnectionTest(false));
    $('#stws_btn_refresh_logs')?.addEventListener('click', refreshLogs);
    $('#stws_btn_clear_base')?.addEventListener('click', async () => {
        await stateStore.clearBaselines();
        globalThis.toastr?.info('已清空本地基线缓存，下次同步将重新比对所有文件。', 'WebDAV Sync');
    });

    // Tab 2 & Tab 3 backend save & test buttons
    $('#stws_btn_srv_save')?.addEventListener('click', saveSchedule);
    $('#stws_btn_save')?.addEventListener('click', saveConnection);
    $('#stws_btn_test')?.addEventListener('click', () => runConnectionTest(true));

    // Initial UI hydrate
    syncProviderUi(false);
    renderEnvVisibility();
    updateDerivedUrlPreview();
    await refreshBackendStatus(false, false);
    await refreshLogs();
    resetFrontendTimer();

    return { runSync, panelBusy: () => isRunning || connectionDirty || scheduleDirty };
}
