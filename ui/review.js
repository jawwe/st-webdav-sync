import { formatBytes } from '../core/protocol.js';

const labels = {
    push: '待上传', pull: '待下载', conflict: '双方冲突', 'missing-character': '缺少角色卡',
    'delete-remote': '本地已删除', 'delete-local': '云端已删除',
};
const choices = { skip: '本次跳过', local: '保留本地', remote: '保留云端', both: '保留两份', delete: '同步删除' };

export function defaultChoice(row) {
    if (row.copy) return 'skip';
    return row.action === 'push' ? 'local' : row.action === 'pull' ? 'remote' : 'skip';
}

function summary(side) {
    if (!side) return '无记录';
    const parts = [];
    if (Number.isFinite(side.messages)) parts.push(`${side.messages} 条消息`);
    if (side.size != null) parts.push(formatBytes(side.size));
    if (side.mtime) parts.push(new Date(side.mtime).toLocaleString());
    if (side.device) parts.push(side.device);
    return parts.join(' · ') || '已有记录';
}

function add(parent, tag, text = '', cls = '') {
    const el = document.createElement(tag);
    el.textContent = text;
    el.className = cls;
    parent.append(el);
    return el;
}

export function reviewDuplicates(groups, activeKey) {
    const dialog = document.createElement('dialog');
    dialog.className = 'stws-review stws-cleanup';
    dialog.setAttribute('aria-label', '清理重复聊天');
    dialog.innerHTML = `
        <header><strong>清理重复聊天</strong>
        <p>每组只选一份保留，未选组不处理。仅比较消息正文和发言角色，时间、备注、分支备选和聊天设置可能不同。</p>
        <input type="search" class="text_pole" placeholder="搜索角色或聊天文件名" aria-label="搜索重复聊天"></header>
        <section></section>
        <footer><div data-count aria-live="polite"></div>
        <button type="button" class="menu_button" data-cancel>取消</button>
        <button type="button" class="menu_button" data-apply>核对清理清单</button></footer>`;
    const list = dialog.querySelector('section');
    const search = dialog.querySelector('input');
    const cancel = dialog.querySelector('[data-cancel]');
    const apply = dialog.querySelector('[data-apply]');
    const count = dialog.querySelector('[data-count]');
    const selected = new Map();
    let confirming = false;
    let result = null;
    function totals() {
        let local = 0, remote = 0;
        for (const { group, keep } of selected.values()) {
            for (const v of group.versions) {
                if (v === keep) continue;
                if (v.local) local++;
                if (v.remote) remote++;
            }
        }
        count.textContent = `已选 ${selected.size} / ${groups.length} 组 · 删除或覆盖本地 ${local} 份、云端 ${remote} 份`;
        apply.disabled = !selected.size;
    }
    const source = v => v.local && v.remote ? '本地和云端' : v.local ? '本地' : '云端';
    function render() {
        list.replaceChildren();
        list.scrollTop = 0;
        search.hidden = confirming;
        cancel.textContent = confirming ? '返回修改' : '取消';
        apply.textContent = confirming ? '确认清理本地和云端' : '核对清理清单';
        if (confirming) add(list, 'p', '以下操作会永久删除或覆盖列出的版本，普通同步的安全删除开关不适用于本次清理。', 'stws-warn');
        groups.forEach((group, index) => {
            const { id, character, versions } = group;
            const keep = selected.get(id)?.keep;
            if (confirming && !keep) return;
            if (!confirming && ![character, ...versions.map(v => v.name)].some(s => s.toLowerCase().includes(search.value.trim().toLowerCase()))) return;
            const card = add(list, 'article');
            add(card, 'b', `${character} · 第 ${index + 1} 组 · ${versions.length} 个版本`);
            const active = versions.find(v => v.local && v.key === activeKey);
            if (active && !confirming) add(card, 'div', '当前正在使用此聊天。如需删除或覆盖它，请先切换到其他聊天。', 'stws-warn');
            for (const v of confirming ? versions : [null, ...versions]) {
                const label = add(card, 'label', '', 'stws-cleanup-option');
                if (!confirming) {
                    const radio = add(label, 'input');
                    radio.type = 'radio';
                    radio.name = 'keep-' + index;
                    radio.checked = v ? keep === v : !keep;
                    radio.disabled = Boolean(active && v && v !== active);
                    radio.onchange = () => {
                        if (v) selected.set(id, { group, keep: v });
                        else selected.delete(id);
                        totals();
                    };
                }
                if (!v) { add(label, 'span', '跳过此组'); continue; }
                const details = add(label, 'div');
                const verb = v === keep ? '保留' : v.key === keep?.key ? '覆盖' : '删除';
                add(details, 'b', (confirming ? verb + ' · ' : '') + v.name, confirming && v !== keep ? 'stws-warn' : '');
                add(details, 'div', [source(v), v.messages + ' 条消息', v.mtime && new Date(v.mtime).toLocaleString(), v.device].filter(Boolean).join(' · '));
                add(details, 'div', v.excerpt, 'stws-review-detail');
            }
        });
        totals();
    }
    search.oninput = render;
    cancel.onclick = () => {
        if (!confirming) return dialog.close();
        confirming = false;
        render();
    };
    apply.onclick = () => {
        if (!confirming) { confirming = true; render(); return; }
        result = [...selected.values()].map(({ group, keep }) => ({
            id: group.id, keys: [...new Set(group.versions.map(v => v.key))], keepKey: keep.key, keepHash: keep.hash,
        }));
        dialog.close();
    };
    render();
    document.body.append(dialog);
    dialog.showModal();
    return new Promise(resolve => dialog.addEventListener('close', () => { dialog.remove(); resolve(result); }, { once: true }));
}

export function reviewChanges(actions, inspect) {
    const dialog = document.createElement('dialog');
    dialog.className = 'stws-review';
    dialog.setAttribute('aria-label', '同步差异清单');
    dialog.innerHTML = `
        <header><strong>同步差异清单</strong>
            <p>保留本地会上传并覆盖云端，保留云端会下载并覆盖本地。只有「保留两份」会新增副本。</p>
            <div class="stws-review-bar">
                <input type="search" class="text_pole" placeholder="搜索角色、聊天或文件名" aria-label="搜索差异">
                <select class="text_pole" aria-label="筛选差异">
                    <option value="all">全部差异</option><option value="conflict">仅冲突</option>
                    <option value="copy">历史副本</option><option value="push">待上传</option>
                    <option value="pull">待下载</option><option value="skip">已跳过</option>
                </select>
                <button type="button" class="menu_button" data-clear>全部跳过</button>
                <button type="button" class="menu_button" data-reset>恢复默认</button>
            </div>
        </header>
        <section></section>
        <footer><div class="stws-review-bar">
            <button type="button" class="menu_button" data-prev>上一页</button><span data-page></span>
            <button type="button" class="menu_button" data-next>下一页</button>
        </div><div data-count aria-live="polite"></div>
        <div class="stws-review-bar"><button type="button" class="menu_button" data-cancel>取消</button>
        <button type="button" class="menu_button stws-btn-primary" data-apply>确认同步</button></div></footer>`;
    const find = selector => dialog.querySelector(selector);
    const list = find('section');
    const search = find('input');
    const filter = find('select');
    const apply = find('[data-apply]');
    const rows = actions.map(item => ({ item, choice: defaultChoice(item) }))
        .sort((a, b) => Number(b.item.action === 'conflict') - Number(a.item.action === 'conflict'));
    const limit = 30;
    let page = 0;
    let result = null;
    let inspecting = 0;
    const totals = () => {
        const n = { local: 0, remote: 0, both: 0, delete: 0, skip: 0 };
        let overwrite = 0;
        for (const { choice, item } of rows) {
            n[choice]++;
            if ((choice === 'local' && item.remote) || (choice === 'remote' && item.local)) overwrite++;
        }
        const selected = rows.length - n.skip;
        find('[data-count]').textContent = `全部页共 ${rows.length} 项 · 上传 ${n.local} · 下载 ${n.remote} · 保留两份 ${n.both} · 跳过 ${n.skip}（覆盖 ${overwrite}，删除 ${n.delete}）`;
        apply.textContent = `确认同步 ${selected} 项`;
        apply.disabled = !selected || inspecting > 0;
    };
    function render() {
        const query = search.value.trim().toLowerCase();
        const shown = rows.filter(({ item, choice }) => item.label.toLowerCase().includes(query)
            && (filter.value === 'all' || item.action === filter.value || (filter.value === 'copy' && item.copy)
                || (filter.value === 'skip' && choice === 'skip')));
        const pages = Math.max(1, Math.ceil(shown.length / limit));
        page = Math.min(page, pages - 1);
        find('[data-page]').textContent = `${shown.length} 项 · ${page + 1} / ${pages} 页`;
        find('[data-prev]').disabled = page === 0;
        find('[data-next]').disabled = page + 1 === pages;
        list.replaceChildren();
        list.scrollTop = 0;
        if (!shown.length) add(list, 'p', '没有符合条件的记录。');
        for (const row of shown.slice(page * limit, (page + 1) * limit)) {
            const { item } = row;
            const card = add(list, 'article');
            const head = add(card, 'div', '', 'stws-review-bar');
            add(head, 'b', item.label);
            add(head, 'span', (item.copy ? '历史副本 · ' : '') + labels[item.action],
                item.action === 'conflict' ? 'stws-warn' : 'stws-muted');
            add(card, 'div', '本地　' + summary(item.local));
            add(card, 'div', '云端　' + summary(item.remote));
            const bar = add(card, 'div', '', 'stws-review-bar');
            const select = add(bar, 'select', '', 'text_pole');
            select.setAttribute('aria-label', item.label);
            for (const key of ['skip', ...item.choices]) add(select, 'option', choices[key]).value = key;
            select.value = row.choice;
            select.disabled = !item.choices.length;
            select.onchange = () => { row.choice = select.value; totals(); };
            if (item.type === 'chat' || item.type === 'group_chat') {
                const btn = add(bar, 'button', '对比末条消息', 'menu_button');
                btn.type = 'button';
                const detail = add(card, 'div', '', 'stws-review-detail');
                btn.onclick = async () => {
                    if (row.detail) {
                        detail.hidden = !detail.hidden;
                        btn.textContent = detail.hidden ? '对比末条消息' : '收起消息';
                        return;
                    }
                    inspecting++;
                    totals();
                    btn.disabled = true;
                    detail.textContent = '正在读取…';
                    try {
                        const current = await inspect(item.key);
                        if (!current || current.localHash !== item.localHash || current.remoteHash !== item.remoteHash) {
                            throw new Error('内容已变化，请取消后重新比对。');
                        }
                        row.detail = `本地　${current.local?.excerpt || '—'}\n云端　${current.remote?.excerpt || '—'}`;
                        detail.textContent = row.detail;
                        btn.textContent = '收起消息';
                    } catch (err) {
                        detail.textContent = err.message;
                    } finally {
                        inspecting--;
                        totals();
                        btn.disabled = false;
                    }
                };
                if (row.detail) { detail.textContent = row.detail; detail.hidden = true; }
            }
        }
        totals();
    }
    search.oninput = filter.onchange = () => { page = 0; render(); };
    find('[data-prev]').onclick = () => { page--; render(); };
    find('[data-next]').onclick = () => { page++; render(); };
    find('[data-clear]').onclick = () => { for (const row of rows) row.choice = 'skip'; render(); };
    find('[data-reset]').onclick = () => { for (const row of rows) row.choice = defaultChoice(row.item); render(); };
    find('[data-cancel]').onclick = () => dialog.close();
    apply.onclick = () => {
        result = rows.filter(row => row.choice !== 'skip').map(({ item, choice }) => ({
            key: item.key, action: item.action, localHash: item.localHash, remoteHash: item.remoteHash, choice,
        }));
        dialog.close();
    };
    render();
    document.body.append(dialog);
    const done = new Promise(resolve => dialog.addEventListener('close', () => {
        dialog.remove();
        resolve(result);
    }, { once: true }));
    dialog.showModal();
    return done;
}
