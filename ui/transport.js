import { SERVER_PLUGIN_BASE, getJsonHeaders } from './st-adapter.js';

export function resolveTransport(mode, serverPlugin) {
    if (mode === 'auto' && serverPlugin.available) return 'server';
    if (mode === 'direct' || mode === 'custom-proxy') return mode;
    return 'st-proxy';
}

export async function postBackend(route, body) {
    const response = await fetch(`${SERVER_PLUGIN_BASE}/${route}`, {
        method: 'POST',
        headers: getJsonHeaders(),
        body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
        throw new Error(data?.error || `后端请求失败（HTTP ${response.status}）`);
    }
    return data;
}

export async function syncBackend(serverPlugin, settings, { dryRun, filterKeys, pullOnly, decisions, inspect }) {
    // Older servers ignore filterKeys, pullOnly and per-request settings.
    if (!serverPlugin.info?.scopedSync) {
        throw new Error('请重新运行安装脚本更新后端插件至 0.3.0 或更高版本，重启酒馆后再同步。');
    }
    if (!serverPlugin.info?.reviewSync) {
        throw new Error('后端不支持差异确认，请更新后端至 0.5.0 或更高版本并重启酒馆。');
    }
    if (!serverPlugin.info?.deviceDeletion) {
        throw new Error('后端不支持按设备管理删除，请更新后端至 0.7.0 或更高版本并重启酒馆。');
    }
    const data = await postBackend('sync', { settings, dryRun, filterKeys, pullOnly, decisions, inspect });
    if (!data.ok || !data.report) throw new Error(data.error || '后端未返回同步结果');
    return data.report;
}
