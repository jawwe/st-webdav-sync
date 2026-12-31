/**
 * Preconfigured WebDAV provider presets, folder composition helpers,
 * legacy baseUrl migration, and version comparison utilities.
 */

export const EXTENSION_VERSION = '0.4.0';
export const REPO_URL = 'https://github.com/jawwe/st-webdav-sync';
export const REMOTE_MANIFEST_URL = 'https://raw.githubusercontent.com/jawwe/st-webdav-sync/main/manifest.json';

/**
 * @typedef {object} WebDavPreset
 * @property {string} id
 * @property {string} name
 * @property {string} serverUrl
 * @property {boolean} editableUrl
 * @property {number} recommendedIntervalMs
 * @property {string} hint
 */

/** @type {ReadonlyArray<WebDavPreset>} */
export const WEBDAV_PRESETS = Object.freeze([
    {
        id: 'jianguoyun',
        name: '坚果云 (Jianguoyun)',
        serverUrl: 'https://dav.jianguoyun.com/dav/',
        editableUrl: false,
        recommendedIntervalMs: 260,
        hint: '请使用坚果云「安全选项 → 第三方应用管理」生成的应用密码，并提前在网盘创建同步文件夹。',
    },
    {
        id: 'infinicloud',
        name: 'InfiniCLOUD (TeraCLOUD)',
        serverUrl: 'https://dav.infinicloud.com/dav/',
        editableUrl: true,
        recommendedIntervalMs: 150,
        hint: '请在 InfiniCLOUD My Page 开启 Apps Connection 获取应用密码；若为专属节点域名可直接修改地址。',
    },
    {
        id: 'koofr',
        name: 'Koofr',
        serverUrl: 'https://app.koofr.net/dav/Koofr/',
        editableUrl: false,
        recommendedIntervalMs: 150,
        hint: '请在 Koofr Preferences → Password 生成专用应用密码。',
    },
    {
        id: 'yandex',
        name: 'Yandex Disk',
        serverUrl: 'https://webdav.yandex.com/',
        editableUrl: false,
        recommendedIntervalMs: 150,
        hint: '请在 Yandex 安全设置中生成 WebDAV 应用密码。',
    },
    {
        id: 'pcloud_us',
        name: 'pCloud (美国区 US)',
        serverUrl: 'https://webdav.pcloud.com/',
        editableUrl: false,
        recommendedIntervalMs: 150,
        hint: '欧洲区账号请选择 pCloud (EU)。',
    },
    {
        id: 'pcloud_eu',
        name: 'pCloud (欧洲区 EU)',
        serverUrl: 'https://ewebdav.pcloud.com/',
        editableUrl: false,
        recommendedIntervalMs: 150,
        hint: '美国区账号请选择 pCloud (US)。',
    },
    {
        id: 'alist_local',
        name: 'Alist / OpenList (本机默认)',
        serverUrl: 'http://127.0.0.1:5244/dav/',
        editableUrl: true,
        recommendedIntervalMs: 50,
        hint: '适用于本机或自建 Alist/OpenList，可按需修改主机与端口。',
    },
    {
        id: 'nextcloud',
        name: 'Nextcloud / ownCloud (模板)',
        serverUrl: 'https://your-domain.com/remote.php/dav/files/USERNAME/',
        editableUrl: true,
        recommendedIntervalMs: 50,
        hint: '请将域名和 USERNAME 替换为你的实际 Nextcloud WebDAV 路径。',
    },
    {
        id: 'custom',
        name: '自定义 (Custom)',
        serverUrl: '',
        editableUrl: true,
        recommendedIntervalMs: 100,
        hint: '可填写任意 WebDAV 服务根地址（如群晖/威联通 NAS、Nginx/Caddy WebDAV 等）。',
    },
]);

/**
 * Find preset by id, falling back to `custom`.
 * @param {string} id
 * @returns {WebDavPreset}
 */
export function getPresetById(id) {
    return WEBDAV_PRESETS.find((p) => p.id === id) || WEBDAV_PRESETS[WEBDAV_PRESETS.length - 1];
}

/**
 * Normalize a sync folder name/subpath (trim whitespace, collapse slashes, strip leading/trailing slashes).
 * @param {string} folder
 * @returns {string}
 */
export function normalizeFolderName(folder) {
    return String(folder || '')
        .trim()
        .replace(/[\\]+/g, '/')
        .replace(/\/+/g, '/')
        .replace(/^\/+|\/+$/g, '');
}

/**
 * Compose full WebDAV target directory URL from server root URL and sync folder name.
 * @param {string} serverUrl
 * @param {string} [syncFolder]
 * @returns {string}
 */
export function composeWebDavBaseUrl(serverUrl, syncFolder = '') {
    const rawServer = String(serverUrl || '').trim();
    if (!rawServer) return '';
    const base = rawServer.endsWith('/') ? rawServer : `${rawServer}/`;
    const folder = normalizeFolderName(syncFolder);
    if (!folder) return base;
    return `${base}${folder}/`;
}

/**
 * Infer provider preset, editable server URL, and sync folder from a legacy `baseUrl`.
 * @param {string} baseUrl
 * @returns {{ providerId: string, customServerUrl: string, syncFolder: string }}
 */
export function inferProviderFromBaseUrl(baseUrl) {
    const trimmed = String(baseUrl || '').trim();
    if (!trimmed) {
        return { providerId: 'jianguoyun', customServerUrl: '', syncFolder: 'st-sync' };
    }
    const normalized = trimmed.endsWith('/') ? trimmed : `${trimmed}/`;

    // Prefer exact prefix match on known non-template presets.
    for (const preset of WEBDAV_PRESETS) {
        if (preset.id === 'custom' || preset.id === 'nextcloud' || !preset.serverUrl) continue;
        const prefix = preset.serverUrl.endsWith('/') ? preset.serverUrl : `${preset.serverUrl}/`;
        if (normalized.toLowerCase().startsWith(prefix.toLowerCase())) {
            const remainder = normalizeFolderName(normalized.slice(prefix.length));
            return {
                providerId: preset.id,
                customServerUrl: preset.editableUrl ? prefix : '',
                syncFolder: remainder,
            };
        }
    }

    return {
        providerId: 'custom',
        customServerUrl: normalized,
        syncFolder: '',
    };
}

/**
 * Compare two semver strings (`-1` if a < b, `0` if equal, `1` if a > b).
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareSemver(a, b) {
    const parse = (v) => String(v || '')
        .trim()
        .replace(/^v/i, '')
        .split(/[.-]/)
        .slice(0, 3)
        .map((n) => {
            const num = Number.parseInt(n, 10);
            return Number.isFinite(num) ? num : 0;
        });
    const pa = parse(a);
    const pb = parse(b);
    for (let i = 0; i < 3; i++) {
        const na = pa[i] ?? 0;
        const nb = pb[i] ?? 0;
        if (na < nb) return -1;
        if (na > nb) return 1;
    }
    return 0;
}
