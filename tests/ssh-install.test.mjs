import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discover, deploy, enablePlugins, confirmRestart } from '../server-plugin/setup.mjs';
import { sshCommand } from '../ui/ssh-install.js';
import { EXTENSION_VERSION } from '../core/presets.js';

async function fixture(t) {
    t.mock.method(console, 'log', () => {});
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'stws setup '));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const root = path.join(home, 'SillyTavern');
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, 'package.json'), '{"name":"sillytavern","type":"module"}');
    await fs.writeFile(path.join(root, 'server.js'), '');
    await fs.writeFile(path.join(root, 'src', 'plugin-loader.js'), '');
    const config = path.join(root, 'config.yaml');
    const source = '# Test\r\nenableServerPlugins: false # retain comment\r\nenableServerPluginsAutoUpdate: false\r\n';
    await fs.writeFile(config, source);
    return { home, root, config, source };
}

// Minimal range fixture. Production uses the target SillyTavern's YAML parser.
const yaml = {
    isMap: () => true,
    isScalar: () => true,
    parseDocument(text) {
        const matches = [...text.matchAll(/^enableServerPlugins: (\w+)/gm)];
        const value = matches[0]?.[1];
        const start = text.indexOf(value);
        return {
            errors: matches.length > 1 ? ['duplicate'] : [],
            get: (_, node) => value === undefined ? undefined : node
                ? { value: JSON.parse(value), range: [start, start + value.length] } : value === 'true',
        };
    },
};

test('SSH commands pin the matching release, preserve stdin and do not restart directly', () => {
    for (const shell of ['sh', 'powershell']) {
        const command = sshCommand(shell);
        assert.ok(command.includes('--branch v' + EXTENSION_VERSION + ' '));
        assert.ok(command.includes('https://github.com/jawwe/st-webdav-sync.git'));
        assert.doesNotMatch(command, /\n|sudo|restart|password/i);
    }
});

test('discover matches a systemd service by directory and detects multiple installations', async t => {
    const { home, root } = await fixture(t);
    const second = path.join(home, 'other-tavern');
    await fs.cp(root, second, { recursive: true });
    const run = (_, args) => args.includes('--user') ? '' : args.includes('list-units')
        ? 'custom.service loaded active running ST' : 'Id=custom.service\nWorkingDirectory=' + root + '\nMainPID=0';
    const options = { home, cwd: root, run, proc: path.join(home, 'proc'), root: '' };
    const results = await discover(options);
    assert.equal(results.filter(r => r.root.startsWith(home)).length, 2);
    const [instance] = await discover({ ...options, root });
    assert.deepEqual(instance.services[0].command, ['systemctl', 'restart', 'custom.service']);
    await assert.rejects(discover({ ...options, root: home }), /ST_ROOT/);
});

test('PM2 matches by id and detects the custom configuration; restart needs an explicit yes', async t => {
    const { home, root } = await fixture(t);
    await fs.mkdir(path.join(home, '.pm2'));
    await fs.writeFile(path.join(home, '.pm2', 'pm2.pid'), '12');
    const run = cmd => cmd !== 'pm2' ? '' : JSON.stringify([{ pm_id: 4, pm2_env: {
        pm_cwd: root, status: 'online', args: ['--configPath=other.yaml'],
    } }]);
    const [instance] = await discover({ home, root, run, proc: path.join(home, 'proc') });
    assert.deepEqual(instance.configs, ['other.yaml']);
    const calls = [];
    const execute = (cmd, args) => { calls.push([cmd, ...args]); return 0; };
    for (const answer of ['', 'no', 'not sure']) {
        assert.equal(await confirmRestart(instance.services[0], async () => answer, execute), false);
    }
    assert.deepEqual(calls, []);
    assert.equal(await confirmRestart(instance.services[0], async () => 'yes', execute), true);
    assert.deepEqual(calls, [['pm2', 'restart', '4']]);
    assert.equal(await confirmRestart(null, async () => 'yes', execute), false);
    assert.equal(calls.length, 1);
});

test('first install and upgrade preserve settings, secrets, state and original YAML', async t => {
    const { root, config, source } = await fixture(t);
    const backup = await deploy(root, config, yaml);
    assert.equal(await fs.readFile(path.join(backup, 'config.yaml'), 'utf8'), source);
    const enabled = source.replace('false', 'true');
    assert.equal(await fs.readFile(config, 'utf8'), enabled);
    const dir = path.join(root, 'plugins', 'st-webdav-sync');
    const data = path.join(dir, 'server-plugin');
    await fs.mkdir(path.join(data, 'state'));
    await fs.writeFile(path.join(data, 'state/sync-state.json'), '{"logs":[]}');
    await fs.writeFile(path.join(data, 'config.json'), '{"password":"fixture"}');
    await fs.writeFile(path.join(dir, 'version.txt'), '0.7.0');
    const upgraded = await deploy(root, config, yaml);
    assert.notEqual(upgraded, backup);
    assert.equal(await fs.readFile(path.join(upgraded, 'plugin-config.json'), 'utf8'), '{"password":"fixture"}');
    assert.equal(await fs.readFile(path.join(data, 'state/sync-state.json'), 'utf8'), '{"logs":[]}');
    assert.equal(await fs.readFile(path.join(data, 'config.json'), 'utf8'), '{"password":"fixture"}');
    assert.equal(await fs.readFile(path.join(dir, 'version.txt'), 'utf8'), EXTENSION_VERSION);
    assert.equal(await fs.readFile(config, 'utf8'), enabled);
});

test('abort on ambiguous YAML or failed rollout and roll back overwritten files', async t => {
    const { root, config, source } = await fixture(t);
    assert.throws(() => enablePlugins(source + source, yaml));
    assert.equal(enablePlugins('port: 8000\n', yaml), 'port: 8000\nenableServerPlugins: true\n');
    const dir = path.join(root, 'plugins', 'st-webdav-sync');
    await fs.mkdir(path.join(dir, 'index.mjs'), { recursive: true });
    await fs.writeFile(path.join(dir, 'version.txt'), '0.7.0');
    await assert.rejects(deploy(root, config, yaml), /非普通文件/);
    assert.equal(await fs.readFile(path.join(dir, 'version.txt'), 'utf8'), '0.7.0');
    assert.equal(await fs.readFile(config, 'utf8'), source);
    await assert.rejects(fs.stat(path.join(dir, 'server-plugin/index.mjs')), { code: 'ENOENT' });
});
