#!/usr/bin/env node
/**
 * Cross-platform installer for the optional SillyTavern Server Plugin.
 * Usage:
 *   node server-plugin/install.mjs <path-to-SillyTavern>
 *
 * Copies `core/` and `server-plugin/` into `<SillyTavern>/plugins/st-webdav-sync/`
 * while preserving any existing `config.json` and `state/`.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

async function exists(p) {
    try {
        await fs.access(p);
        return true;
    } catch {
        return false;
    }
}

async function main() {
    const stRoot = process.argv[2];
    if (!stRoot) {
        console.error('Usage: node server-plugin/install.mjs <path-to-SillyTavern>');
        process.exit(1);
    }

    const targetDir = path.resolve(stRoot, 'plugins', 'st-webdav-sync');
    const targetCore = path.join(targetDir, 'core');
    const targetServer = path.join(targetDir, 'server-plugin');

    await fs.mkdir(targetDir, { recursive: true });

    // Preserve existing config.json & state/ when upgrading.
    const cfgPath = path.join(targetServer, 'config.json');
    const stateDir = path.join(targetServer, 'state');
    const savedCfg = (await exists(cfgPath)) ? await fs.readFile(cfgPath) : null;
    const tmpStateBackup = path.join(targetDir, '.state-backup-tmp');
    const hadState = await exists(stateDir);
    if (hadState) {
        await fs.rm(tmpStateBackup, { recursive: true, force: true });
        await fs.cp(stateDir, tmpStateBackup, { recursive: true });
    }

    await fs.rm(targetCore, { recursive: true, force: true });
    await fs.rm(targetServer, { recursive: true, force: true });

    await fs.cp(path.join(repoRoot, 'core'), targetCore, { recursive: true });
    // SillyTavern's plugins/package.json defaults to CommonJS, but core/*.js uses ESM.
    await fs.writeFile(path.join(targetCore, 'package.json'), '{"type":"module"}\n', 'utf8');
    await fs.cp(path.join(repoRoot, 'server-plugin'), targetServer, {
        recursive: true,
        filter: (src) => {
            const rel = path.relative(path.join(repoRoot, 'server-plugin'), src);
            if (!rel) return true;
            return rel !== 'config.json' && !rel.startsWith('state');
        },
    });

    if (savedCfg) {
        await fs.writeFile(cfgPath, savedCfg);
    }
    if (hadState) {
        await fs.cp(tmpStateBackup, stateDir, { recursive: true });
        await fs.rm(tmpStateBackup, { recursive: true, force: true });
    }

    // Generate thin entry module so SillyTavern loads the plugin cleanly from plugins/st-webdav-sync/index.mjs
    const entryCode = `export { info, init, exit } from './server-plugin/index.mjs';\n`;
    await fs.writeFile(path.join(targetDir, 'index.mjs'), entryCode, 'utf8');

    console.info(`✓ Installed st-webdav-sync Server Plugin to: ${targetDir}`);
    console.info('Next steps:');
    console.info('  1. Set `enableServerPlugins: true` in SillyTavern config.yaml');
    console.info('  2. Restart SillyTavern');
    console.info('  3. Open the WebDAV Chat Sync panel in the UI to configure & enable daily schedule (e.g. 05:00).');
}

main().catch((err) => {
    console.error('Install failed:', err);
    process.exit(1);
});
