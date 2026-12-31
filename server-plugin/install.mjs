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

    const targetDir = await install(stRoot);
    console.info(`✓ Installed st-webdav-sync Server Plugin to: ${targetDir}`);
    console.info('Set enableServerPlugins: true in config.yaml, then restart SillyTavern.');
}

export async function install(stRoot) {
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
            return ['index.mjs', 'fs-adapter.mjs', 'scheduler.mjs'].includes(rel);
        },
    });

    const { version } = JSON.parse(await fs.readFile(path.join(repoRoot, 'manifest.json'), 'utf8'));
    await fs.writeFile(path.join(targetDir, 'version.txt'), version, 'utf8');
    await fs.copyFile(path.join(repoRoot, 'server-plugin', 'bootstrap.mjs'), path.join(targetDir, 'index.mjs'));

    return targetDir;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(err => {
        console.error('Install failed:', err.message);
        process.exitCode = 1;
    });
}
