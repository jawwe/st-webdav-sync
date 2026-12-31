#!/usr/bin/env node
// Interactive SSH installer. Only the fixed runtime files are deployed into plugins/.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { install } from './install.mjs';

const packageId = 'st-webdav-sync';
const version = JSON.parse(await fs.readFile(new URL('../manifest.json', import.meta.url), 'utf8')).version;
const stat = async file => fs.lstat(file).catch(err => {
    if (err.code !== 'ENOENT') throw err;
    return null;
});

function query(program, args) {
    const result = spawnSync(program, args, { encoding: 'utf8', timeout: 4000, windowsHide: true });
    return result.status === 0 ? result.stdout.trim() : '';
}

export async function isTavern(dir) {
    try {
        const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
        return pkg.name?.toLowerCase() === 'sillytavern'
            && (await stat(path.join(dir, 'server.js')))?.isFile()
            && (await stat(path.join(dir, 'src', 'plugin-loader.js')))?.isFile();
    } catch { return false; }
}

function configArg(args) {
    for (const [i, arg] of args.entries()) {
        if (arg === '--configPath') return args[i + 1];
        if (arg.startsWith('--configPath=')) return arg.slice(13);
    }
}

export async function discover({ home = os.homedir(), cwd = process.cwd(), run = query,
    proc = '/proc', root = process.env.ST_ROOT, docker = false } = {}) {
    const found = new Map();
    const add = async (dir, service, config) => {
        if (!dir || !await isTavern(dir)) return;
        const real = await fs.realpath(dir);
        const record = found.get(real) || { root: real, services: [], configs: [] };
        if (service && !record.services.some(s => s.label === service.label)) record.services.push(service);
        if (config && !record.configs.includes(config)) record.configs.push(config);
        found.set(real, record);
    };
    if (root) {
        await add(root);
        if (!found.size) throw new Error('ST_ROOT 不是有效的 SillyTavern 目录。');
    }
    if (!docker) {
        // Match the service by its actual working directory, not a guessed unit name.
        for (const scope of [[], ['--user']]) {
            const lines = run('systemctl', [...scope, 'list-units', '--type=service', '--state=running', '--no-legend', '--plain']);
            const units = lines.split('\n').map(l => l.trim().split(/\s+/)[0]).filter(u => /^[\w@.:-]+\.service$/.test(u));
            if (!units.length) continue;
            const details = run('systemctl', [...scope, 'show', '-p', 'Id', '-p', 'WorkingDirectory', '-p', 'MainPID', ...units]);
            for (const block of details.split(/\r?\n\r?\n/)) {
                const id = /^Id=(.+)$/m.exec(block)?.[1];
                const dir = /^WorkingDirectory=(.+)$/m.exec(block)?.[1];
                if (!units.includes(id)) continue;
                const pid = /^MainPID=(\d+)$/m.exec(block)?.[1];
                const actual = pid && await fs.readlink(path.join(proc, pid, 'cwd')).catch(() => null);
                await add(actual && await isTavern(actual) ? actual : dir, { label: 'systemd ' + (scope.length ? '--user ' : '') + id,
                    command: ['systemctl', ...scope, 'restart', id] });
            }
        }
        // Avoid starting a new PM2 daemon just to look for applications.
        if (await stat(path.join(process.env.PM2_HOME || path.join(home, '.pm2'), 'pm2.pid'))) {
            const raw = run('pm2', ['jlist']);
            let apps = [];
            try { apps = JSON.parse(raw); } catch { /* PM2 unavailable */ }
            for (const app of apps) {
                const env = app.pm2_env;
                if (!Number.isInteger(app.pm_id) || !env?.pm_cwd || env.status !== 'online') continue;
                await add(env.pm_cwd, { label: 'PM2 #' + app.pm_id, command: ['pm2', 'restart', String(app.pm_id)] },
                    Array.isArray(env.args) && configArg(env.args));
            }
        }
    }
    for (const pid of await fs.readdir(proc).catch(() => [])) {
        if (!/^\d+$/.test(pid)) continue;
        const base = path.join(proc, pid);
        const args = (await fs.readFile(path.join(base, 'cmdline'), 'utf8').catch(() => '')).split('\0');
        const script = args.find(a => /(^|\/)server\.js$/.test(a));
        if (!script) continue;
        const dir = await fs.readlink(path.join(base, 'cwd')).catch(() => null);
        if (dir) await add(path.dirname(path.resolve(dir, script)), null, configArg(args));
    }
    if (root) return [found.get(await fs.realpath(root))];
    for (let dir = cwd; dir !== path.dirname(dir); dir = path.dirname(dir)) await add(dir);
    for (const parent of [home, path.join(home, 'apps'), path.join(home, 'code'), '/opt', '/srv', '/home/node']) {
        for (const child of await fs.readdir(parent, { withFileTypes: true }).catch(() => [])) {
            if (child.isDirectory() && /tavern|^st$|^app$/i.test(child.name)) await add(path.join(parent, child.name));
        }
    }
    return [...found.values()];
}

export function enablePlugins(source, yaml) {
    const doc = yaml.parseDocument(source, { prettyErrors: false });
    if (doc.errors.length || !yaml.isMap(doc.contents)) throw new Error('config.yaml 格式异常，未修改。');
    const key = 'enableServerPlugins';
    const value = doc.get(key, true);
    if (value?.value === true) return source;
    let output;
    if (value === undefined) {
        const newline = source.includes('\r\n') ? '\r\n' : '\n';
        output = source + (source.endsWith('\n') ? '' : newline) + key + ': true' + newline;
    } else {
        if (!yaml.isScalar(value) || !value.range || value.value !== false) {
            throw new Error('enableServerPlugins 不是布尔值，未修改。');
        }
        output = source.slice(0, value.range[0]) + 'true' + source.slice(value.range[1]);
    }
    const check = yaml.parseDocument(output, { prettyErrors: false });
    if (check.errors.length || check.get(key) !== true) throw new Error('配置校验失败，未修改。');
    return output;
}

async function replaceFile(file, data, previous) {
    const temp = file + '.stws-' + randomUUID();
    try {
        await fs.writeFile(temp, data, { flag: 'wx', mode: previous ? previous.mode & 0o777 : 0o644 });
        if (previous && process.platform !== 'win32') {
            if (process.getuid() === 0) await fs.chown(temp, previous.uid, previous.gid);
            await fs.chmod(temp, previous.mode & 0o777);
        }
        await fs.rename(temp, file);
    } finally {
        await fs.rm(temp, { force: true });
    }
}

export async function deploy(root, config, yaml = createRequire(path.join(root, 'package.json'))('yaml')) {
    if (!await isTavern(root)) throw new Error('无法确认酒馆目录，已停止。');
    config = await fs.realpath(config);
    const source = await fs.readFile(config, 'utf8');
    const updated = enablePlugins(source, yaml);
    const target = path.join(root, 'plugins', packageId);
    for (const dir of [target, path.join(target, 'server-plugin'), path.join(target, 'core')]) {
        if ((await stat(dir))?.isSymbolicLink()) throw new Error('插件目标包含符号链接，已停止。');
    }
    const old = path.join(target, 'version.txt');
    if (await stat(old)) {
        const installed = (await fs.readFile(old, 'utf8')).trim();
        if (installed.localeCompare(version, 'en', { numeric: true }) > 0) throw new Error('本机已有更新版本，请先更新前端再复制命令。');
    }
    const backup = await fs.mkdtemp(path.join(path.dirname(config), '.stws-backup-' + Date.now() + '-'));
    console.log('备份目录：' + backup);
    await fs.writeFile(path.join(backup, 'config.yaml'), source, { mode: 0o600 });
    const pluginConfig = path.join(target, 'server-plugin', 'config.json');
    if (await stat(pluginConfig)) await fs.copyFile(pluginConfig, path.join(backup, 'plugin-config.json'));
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'stws-stage-'));
    const undo = [];
    try {
        const stage = await install(temp);
        const backend = await import(pathToFileURL(path.join(stage, 'server-plugin/index.mjs')).href);
        if (backend.version !== version || backend.info.id !== packageId) throw new Error('后端版本校验失败。');
        const write = async (file, data, relative) => {
            const prev = await stat(file);
            if (prev && !prev.isFile()) throw new Error('拒绝覆盖非普通文件：' + file);
            const saved = prev && await fs.readFile(file);
            if (saved && relative) {
                const dest = path.join(backup, 'plugin', relative);
                await fs.mkdir(path.dirname(dest), { recursive: true });
                await fs.writeFile(dest, saved);
            }
            await fs.mkdir(path.dirname(file), { recursive: true });
            await replaceFile(file, data, prev);
            undo.push(() => prev ? replaceFile(file, saved, prev) : fs.unlink(file));
        };
        for (const dir of ['core', 'server-plugin', '']) {
            for (const name of dir ? await fs.readdir(path.join(stage, dir)) : ['version.txt', 'index.mjs']) {
                const rel = path.join(dir, name);
                await write(path.join(target, rel), await fs.readFile(path.join(stage, rel)), rel);
            }
        }
        if (await fs.readFile(config, 'utf8') !== source) throw new Error('安装过程中配置已变化。');
        if (updated !== source) await write(config, updated);
        console.log('后端 v' + version + ' 安装完成，已保留同步状态。');
        return backup;
    } catch (error) {
        for (const revert of undo.reverse()) {
            try { await revert(); } catch { console.error('回退失败，请检查备份目录：' + backup); }
        }
        throw error;
    } finally {
        await fs.rm(temp, { recursive: true, force: true });
    }
}

export async function confirmRestart(service, ask, execute = (program, args) =>
    spawnSync(program, args, { stdio: 'inherit' }).status) {
    if (!service) {
        console.log('未确认服务管理器。请使用原启动方式手动重启酒馆，脚本不会结束 Node 进程。');
        return false;
    }
    const [program, ...args] = service.command;
    if (!/^(yes|y|是)$/i.test((await ask('立即重启 ' + service.label + '？会中断当前连接 [y/N] ')).trim())) {
        console.log('已跳过重启。稍后可执行：' + service.command.join(' '));
        return false;
    }
    const sudo = program === 'systemctl' && !args.includes('--user') && process.getuid?.() !== 0;
    const status = sudo ? execute('sudo', service.command) : execute(program, args);
    if (status !== 0) throw new Error('插件已安装，重启失败。请检查权限并手动执行：' + service.command.join(' '));
    console.log('已执行重启，请回到网页检查后端状态。');
    return true;
}

async function main() {
    if (Number(process.versions.node.split('.')[0]) < 18) throw new Error('需要 Node.js 18 或更高版本。');
    const docker = process.argv.includes('--container');
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
    const lines = rl[Symbol.asyncIterator]();
    const ask = async prompt => {
        if (!process.stdin.isTTY) return '';
        process.stdout.write(prompt);
        const { value } = await lines.next();
        return String(value || '').trim();
    };
    try {
        const candidates = await discover({ docker });
        let selected;
        if (candidates.length === 1) selected = candidates[0];
        else if (candidates.length) {
            candidates.forEach((c, i) => console.log(i + 1, c.root, c.services.map(s => s.label).join(', ')));
            selected = candidates[Number(await ask('检测到多个酒馆，请输入目标编号（回车取消）：')) - 1];
            if (!selected) throw new Error('未选择目标，已取消。');
        } else {
            const dir = await ask('未自动找到酒馆，输入 SillyTavern 根目录绝对路径（回车取消）：');
            if (!path.isAbsolute(dir) || !await isTavern(dir)) throw new Error('目录无效，未修改文件。');
            selected = { root: await fs.realpath(dir), services: [], configs: [] };
        }
        const { root, services, configs } = selected;
        const paths = [...new Set(configs.map(file => path.resolve(root, file)))];
        if (!process.env.ST_CONFIG && paths.length > 1) throw new Error('同一目录检测到多个配置，请使用 ST_CONFIG 指定配置文件。');
        const config = await fs.realpath(path.resolve(root, process.env.ST_CONFIG || paths[0] || 'config.yaml'));
        const service = services.length === 1 && paths.length <= 1 && !process.env.ST_CONFIG ? services[0] : null;
        console.log('酒馆目录：' + root + '\n配置文件：' + config);
        console.log('运行环境：' + process.platform + ' ' + process.version + ' · ' + (docker ? 'Docker' : service?.label || 'Node / 手动管理'));
        console.log('将备份配置，启用服务器插件并安装或升级 WebDAV 后端至 v' + version + '。');
        if (!/^(yes|y|是)$/i.test(await ask('确认安装？[y/N] '))) throw new Error('安装已取消，未修改文件。');
        await deploy(root, config);
        if (!docker) await confirmRestart(service, async prompt => {
            const answer = await ask(prompt);
            rl.close(); // Return the terminal to sudo before invoking systemctl.
            return answer;
        });
    } finally {
        rl.close();
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(err => {
        console.error('安装助手：' + err.message);
        process.exitCode = 1;
    });
}
