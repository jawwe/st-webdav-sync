import { EXTENSION_VERSION, REPO_URL } from '../core/presets.js';

// Never interpolate user input, credentials, host paths or remote manifest data.
export function sshCommand(shell = 'sh') {
    if (!/^\d+\.\d+\.\d+$/.test(EXTENSION_VERSION)) throw new Error('无效的版本号');
    const clone = `git -c advice.detachedHead=false clone --quiet --depth 1 --branch v${EXTENSION_VERSION} ${REPO_URL}.git`;
    if (shell === 'powershell') {
        return `& { $d = Join-Path ([IO.Path]::GetTempPath()) ('stws-' + [guid]::NewGuid()); try { ${clone} $d; if ($LASTEXITCODE -eq 0) { node (Join-Path $d 'server-plugin/setup.mjs') } } finally { if (Test-Path -LiteralPath $d) { Remove-Item -LiteralPath $d -Recurse -Force } } }`;
    }
    return `sh -c 'd=$(mktemp -d) || exit 1; ${clone} "$d" && sh "$d/server-plugin/ssh-install.sh"; rc=$?; rm -rf -- "$d"; exit "$rc"'`;
}

export function mountSshInstaller(panel, onCopy) {
    const select = panel.querySelector('select');
    const command = panel.querySelector('textarea');
    const status = panel.querySelector('[role=status]');
    const update = () => {
        command.value = sshCommand(select.value);
        status.textContent = '';
    };
    select.addEventListener('change', update);
    update();
    panel.querySelector('button').addEventListener('click', async () => {
        let copied = false;
        try {
            await navigator.clipboard.writeText(command.value);
            copied = true;
        } catch {
            // Plain HTTP LAN pages often lack the asynchronous Clipboard API.
            command.focus();
            command.select();
            try { copied = document.execCommand('copy'); } catch { /* keep selection */ }
        }
        status.textContent = copied
            ? '已复制。请在服务器 SSH 终端执行，按提示分别确认安装和重启。'
            : '浏览器限制复制，已选中命令，请手动复制。';
        onCopy();
    });
}
