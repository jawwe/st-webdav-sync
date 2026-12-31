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

    // Overlay code only. Never move or delete live credentials, baselines or logs.
    await fs.cp(path.join(repoRoot, 'core'), targetCore, { recursive: true });
    // SillyTavern's plugins/package.json defaults to CommonJS, but core/*.js uses ESM.
    await fs.writeFile(path.join(targetCore, 'package.json'), '{"type":"module"}\n', 'utf8');
    await fs.cp(path.join(repoRoot, 'server-plugin'), targetServer, {
        recursive: true,
        filter: (src) => {
            const rel = path.relative(path.join(repoRoot, 'server-plugin'), src);
            if (!rel) return true;
            return rel.endsWith('.mjs') && rel !== 'bootstrap.mjs' && rel !== 'install.mjs';
        },
    });

    const { version } = JSON.parse(await fs.readFile(path.join(repoRoot, 'manifest.json'), 'utf8'));
    await fs.writeFile(path.join(targetDir, 'version.txt'), version, 'utf8');
    await fs.copyFile(path.join(repoRoot, 'server-plugin', 'bootstrap.mjs'), path.join(targetDir, 'index.mjs'));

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
