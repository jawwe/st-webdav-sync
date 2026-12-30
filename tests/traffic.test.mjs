import test from 'node:test';
import assert from 'node:assert/strict';
import {
    JIANGUOYUN_DEFAULT_DOWNLOAD_LIMIT,
    JIANGUOYUN_DEFAULT_UPLOAD_LIMIT,
    addTrafficUsage,
    calibrateTrafficState,
    computeCycleKey,
    createDefaultTrafficState,
    formatTrafficSize,
    getTrafficSummary,
    mergeTrafficStates,
    normalizeTrafficState,
} from '../core/traffic.js';

test('computeCycleKey handles same-month, before-resetDay, and year rollover', () => {
    assert.equal(computeCycleKey(1, new Date(2026, 11, 30)), '2026-12-01');
    assert.equal(computeCycleKey(15, new Date(2026, 11, 20)), '2026-12-15');
    assert.equal(computeCycleKey(15, new Date(2026, 11, 10)), '2026-11-15');
    assert.equal(computeCycleKey(15, new Date(2027, 0, 5)), '2026-12-15');
});

test('normalizeTrafficState resets usage automatically on billing cycle change', () => {
    const oldState = {
        cycleKey: '2026-11-01',
        resetDay: 1,
        uploadLimitBytes: JIANGUOYUN_DEFAULT_UPLOAD_LIMIT,
        downloadLimitBytes: JIANGUOYUN_DEFAULT_DOWNLOAD_LIMIT,
        uploadedBytes: 500_000,
        downloadedBytes: 900_000,
        updatedAt: '2026-11-30T10:00:00.000Z',
        calibratedAt: '2026-11-05T10:00:00.000Z',
    };
    const rolled = normalizeTrafficState(oldState, new Date(2026, 11, 1));
    assert.equal(rolled.cycleKey, '2026-12-01');
    assert.equal(rolled.uploadedBytes, 0);
    assert.equal(rolled.downloadedBytes, 0);
    assert.equal(rolled.calibratedAt, '');
});

test('addTrafficUsage, calibrateTrafficState, mergeTrafficStates, and getTrafficSummary work accurately', () => {
    const t0 = new Date(2026, 11, 10, 10, 0, 0);
    const t1 = new Date(2026, 11, 10, 11, 0, 0);
    const t2 = new Date(2026, 11, 10, 12, 0, 0);

    let local = createDefaultTrafficState(t0, 1);
    local = addTrafficUsage(local, { uploadedBytes: 10 * 1024 * 1024, downloadedBytes: 2 * 1024 * 1024 }, t0);

    let remote = createDefaultTrafficState(t0, 1);
    remote = addTrafficUsage(remote, { uploadedBytes: 25 * 1024 * 1024, downloadedBytes: 8 * 1024 * 1024 }, t1);

    const merged = mergeTrafficStates(local, remote, t1);
    assert.equal(merged.uploadedBytes, 25 * 1024 * 1024);
    assert.equal(merged.downloadedBytes, 8 * 1024 * 1024);

    // Newer manual calibration overrides stale higher counts
    const calibrated = calibrateTrafficState(merged, {
        uploadedMb: 12.5,
        downloadedMb: 5.25,
        uploadLimitGb: 1,
        downloadLimitGb: 3,
        resetDay: 1,
    }, t2);
    const afterMerge = mergeTrafficStates(remote, calibrated, t2);
    assert.equal(afterMerge.uploadedBytes, Math.round(12.5 * 1024 * 1024));
    assert.equal(afterMerge.downloadedBytes, Math.round(5.25 * 1024 * 1024));

    const summary = getTrafficSummary(afterMerge, t2);
    assert.equal(summary.remainingUploadBytes, JIANGUOYUN_DEFAULT_UPLOAD_LIMIT - afterMerge.uploadedBytes);
    assert.equal(summary.remainingDownloadBytes, JIANGUOYUN_DEFAULT_DOWNLOAD_LIMIT - afterMerge.downloadedBytes);
    assert.equal(formatTrafficSize(0), '0.00 MB');
    assert.equal(formatTrafficSize(25.12 * 1024 * 1024), '25.12 MB');
    assert.equal(formatTrafficSize(JIANGUOYUN_DEFAULT_UPLOAD_LIMIT), '1.00 GB');
    assert.equal(formatTrafficSize(JIANGUOYUN_DEFAULT_DOWNLOAD_LIMIT), '3.00 GB');
});
