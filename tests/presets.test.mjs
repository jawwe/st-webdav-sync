import test from 'node:test';
import assert from 'node:assert/strict';
import {
    WEBDAV_PRESETS,
    compareSemver,
    composeWebDavBaseUrl,
    getPresetById,
    inferProviderFromBaseUrl,
    normalizeFolderName,
} from '../core/presets.js';

test('WEBDAV_PRESETS lists jianguoyun first and custom strictly last', () => {
    assert.ok(WEBDAV_PRESETS.length >= 5);
    assert.equal(WEBDAV_PRESETS[0].id, 'jianguoyun');
    assert.equal(WEBDAV_PRESETS[WEBDAV_PRESETS.length - 1].id, 'custom');
    assert.equal(getPresetById('nonexistent').id, 'custom');
    assert.equal(getPresetById('jianguoyun').serverUrl, 'https://dav.jianguoyun.com/dav/');
    assert.equal(getPresetById('jianguoyun').editableUrl, false);
});

test('normalizeFolderName and composeWebDavBaseUrl clean slashes properly', () => {
    assert.equal(normalizeFolderName('  /st-sync/  '), 'st-sync');
    assert.equal(normalizeFolderName('Apps\\ST//sync/'), 'Apps/ST/sync');
    assert.equal(
        composeWebDavBaseUrl('https://dav.jianguoyun.com/dav', '/st-sync/'),
        'https://dav.jianguoyun.com/dav/st-sync/'
    );
    assert.equal(
        composeWebDavBaseUrl('https://dav.jianguoyun.com/dav/', ''),
        'https://dav.jianguoyun.com/dav/'
    );
    assert.equal(composeWebDavBaseUrl('', 'st-sync'), '');
});

test('inferProviderFromBaseUrl migrates legacy baseUrl values accurately', () => {
    assert.deepEqual(
        inferProviderFromBaseUrl('https://dav.jianguoyun.com/dav/my-chat-sync/'),
        { providerId: 'jianguoyun', customServerUrl: '', syncFolder: 'my-chat-sync' }
    );
    assert.deepEqual(
        inferProviderFromBaseUrl('https://app.koofr.net/dav/Koofr/ST/data'),
        { providerId: 'koofr', customServerUrl: '', syncFolder: 'ST/data' }
    );
    assert.deepEqual(
        inferProviderFromBaseUrl('https://nas.example.com:5006/st-sync'),
        { providerId: 'custom', customServerUrl: 'https://nas.example.com:5006/st-sync/', syncFolder: '' }
    );
});

test('compareSemver compares versions numerically', () => {
    assert.equal(compareSemver('0.1.0', '0.2.0'), -1);
    assert.equal(compareSemver('v0.2.0', '0.2.0'), 0);
    assert.equal(compareSemver('0.10.0', '0.2.0'), 1);
    assert.equal(compareSemver('1.0.0', '0.9.9'), 1);
});
