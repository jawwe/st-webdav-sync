/**
 * Monthly traffic quota tracker for Jianguoyun WebDAV.
 * Because Jianguoyun WebDAV does not expose RFC 4331 quota properties,
 * usage is accumulated from actual HTTP transfer bytes, synced across devices
 * inside `manifest.json.gz`, and supports manual calibration against the web UI.
 */

export const JIANGUOYUN_DEFAULT_UPLOAD_LIMIT = 1024 * 1024 * 1024; // 1.00 GiB
export const JIANGUOYUN_DEFAULT_DOWNLOAD_LIMIT = 3 * 1024 * 1024 * 1024; // 3.00 GiB
export const DEFAULT_RESET_DAY = 1;

const MIB = 1024 * 1024;
const GIB = 1024 * 1024 * 1024;

/**
 * @typedef {object} TrafficState
 * @property {string} cycleKey
 * @property {number} resetDay
 * @property {number} uploadLimitBytes
 * @property {number} downloadLimitBytes
 * @property {number} uploadedBytes
 * @property {number} downloadedBytes
 * @property {string} updatedAt
 * @property {string} calibratedAt
 */

/**
 * Clamp billing reset day to 1..28 so every month has the day.
 * @param {any} day
 * @returns {number}
 */
export function clampResetDay(day) {
    const n = Math.floor(Number(day));
    if (!Number.isFinite(n)) return DEFAULT_RESET_DAY;
    return Math.max(1, Math.min(28, n));
}

/**
 * Compute billing cycle start key (`YYYY-MM-DD`) for the given date and reset day.
 * @param {number} [resetDay=1]
 * @param {Date} [now]
 * @returns {string}
 */
export function computeCycleKey(resetDay = DEFAULT_RESET_DAY, now = new Date()) {
    const day = clampResetDay(resetDay);
    let year = now.getFullYear();
    let month = now.getMonth(); // 0-indexed
    if (now.getDate() < day) {
        month -= 1;
        if (month < 0) {
            month = 11;
            year -= 1;
        }
    }
    const mm = String(month + 1).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    return `${year}-${mm}-${dd}`;
}

/**
 * Create a clean default traffic state for the current billing cycle.
 * @param {Date} [now]
 * @param {number} [resetDay=1]
 * @returns {TrafficState}
 */
export function createDefaultTrafficState(now = new Date(), resetDay = DEFAULT_RESET_DAY) {
    const rd = clampResetDay(resetDay);
    return {
        cycleKey: computeCycleKey(rd, now),
        resetDay: rd,
        uploadLimitBytes: JIANGUOYUN_DEFAULT_UPLOAD_LIMIT,
        downloadLimitBytes: JIANGUOYUN_DEFAULT_DOWNLOAD_LIMIT,
        uploadedBytes: 0,
        downloadedBytes: 0,
        updatedAt: now.toISOString(),
        calibratedAt: '',
    };
}

/**
 * Normalize raw persisted traffic state and auto-reset usage on billing cycle rollover.
 * @param {Partial<TrafficState> | null | undefined} raw
 * @param {Date} [now]
 * @returns {TrafficState}
 */
export function normalizeTrafficState(raw, now = new Date()) {
    const rd = clampResetDay(raw?.resetDay ?? DEFAULT_RESET_DAY);
    const currentCycle = computeCycleKey(rd, now);
    const uploadLimitBytes = Number(raw?.uploadLimitBytes) > 0
        ? Number(raw?.uploadLimitBytes)
        : JIANGUOYUN_DEFAULT_UPLOAD_LIMIT;
    const downloadLimitBytes = Number(raw?.downloadLimitBytes) > 0
        ? Number(raw?.downloadLimitBytes)
        : JIANGUOYUN_DEFAULT_DOWNLOAD_LIMIT;

    const sameCycle = Boolean(raw?.cycleKey) && raw?.cycleKey === currentCycle;
    return {
        cycleKey: currentCycle,
        resetDay: rd,
        uploadLimitBytes,
        downloadLimitBytes,
        uploadedBytes: sameCycle ? Math.max(0, Number(raw?.uploadedBytes || 0)) : 0,
        downloadedBytes: sameCycle ? Math.max(0, Number(raw?.downloadedBytes || 0)) : 0,
        updatedAt: raw?.updatedAt ? String(raw.updatedAt) : now.toISOString(),
        calibratedAt: sameCycle && raw?.calibratedAt ? String(raw.calibratedAt) : '',
    };
}

/**
 * Accumulate transfer bytes onto a traffic state (auto-rolling month if needed).
 * @param {Partial<TrafficState> | null | undefined} state
 * @param {{ uploadedBytes?: number, downloadedBytes?: number }} delta
 * @param {Date} [now]
 * @returns {TrafficState}
 */
export function addTrafficUsage(state, delta = {}, now = new Date()) {
    const norm = normalizeTrafficState(state, now);
    const up = Math.max(0, Number(delta.uploadedBytes || 0));
    const down = Math.max(0, Number(delta.downloadedBytes || 0));
    return {
        ...norm,
        uploadedBytes: norm.uploadedBytes + up,
        downloadedBytes: norm.downloadedBytes + down,
        updatedAt: now.toISOString(),
    };
}

/**
 * Manually calibrate traffic state against Jianguoyun's web dashboard values.
 * @param {Partial<TrafficState> | null | undefined} state
 * @param {{
 *   uploadedMb?: number,
 *   downloadedMb?: number,
 *   uploadLimitGb?: number,
 *   downloadLimitGb?: number,
 *   resetDay?: number,
 * }} input
 * @param {Date} [now]
 * @returns {TrafficState}
 */
export function calibrateTrafficState(state, input = {}, now = new Date()) {
    const rd = input.resetDay !== undefined ? clampResetDay(input.resetDay) : clampResetDay(state?.resetDay);
    const base = normalizeTrafficState({ ...state, resetDay: rd }, now);
    const iso = now.toISOString();

    const uploadLimitBytes = input.uploadLimitGb !== undefined && Number(input.uploadLimitGb) > 0
        ? Math.round(Number(input.uploadLimitGb) * GIB)
        : base.uploadLimitBytes;
    const downloadLimitBytes = input.downloadLimitGb !== undefined && Number(input.downloadLimitGb) > 0
        ? Math.round(Number(input.downloadLimitGb) * GIB)
        : base.downloadLimitBytes;
    const uploadedBytes = input.uploadedMb !== undefined && Number.isFinite(Number(input.uploadedMb))
        ? Math.max(0, Math.round(Number(input.uploadedMb) * MIB))
        : base.uploadedBytes;
    const downloadedBytes = input.downloadedMb !== undefined && Number.isFinite(Number(input.downloadedMb))
        ? Math.max(0, Math.round(Number(input.downloadedMb) * MIB))
        : base.downloadedBytes;

    return {
        cycleKey: computeCycleKey(rd, now),
        resetDay: rd,
        uploadLimitBytes,
        downloadLimitBytes,
        uploadedBytes,
        downloadedBytes,
        updatedAt: iso,
        calibratedAt: iso,
    };
}

/**
 * Merge local and remote traffic states (synced via `manifest.json.gz`).
 * If one side has a newer manual calibration, it wins; otherwise take max usage
 * so concurrent devices don't overwrite each other's accounted bytes.
 * @param {Partial<TrafficState> | null | undefined} localState
 * @param {Partial<TrafficState> | null | undefined} remoteState
 * @param {Date} [now]
 * @returns {TrafficState}
 */
export function mergeTrafficStates(localState, remoteState, now = new Date()) {
    if (!localState && !remoteState) return createDefaultTrafficState(now);
    if (!remoteState) return normalizeTrafficState(localState, now);
    if (!localState) return normalizeTrafficState(remoteState, now);

    const loc = normalizeTrafficState(localState, now);
    const rem = normalizeTrafficState(remoteState, now);

    const ts = (iso) => {
        const t = Date.parse(iso || '');
        return Number.isFinite(t) ? t : 0;
    };

    const locCal = ts(loc.calibratedAt);
    const remCal = ts(rem.calibratedAt);
    const locUpd = ts(loc.updatedAt);
    const remUpd = ts(rem.updatedAt);

    if (remCal > locCal && remCal > locUpd) return rem;
    if (locCal > remCal && locCal > remUpd) return loc;

    const latest = remUpd >= locUpd ? rem : loc;
    const latestCal = remCal >= locCal ? rem.calibratedAt : loc.calibratedAt;
    return {
        cycleKey: latest.cycleKey,
        resetDay: latest.resetDay,
        uploadLimitBytes: latest.uploadLimitBytes,
        downloadLimitBytes: latest.downloadLimitBytes,
        uploadedBytes: Math.max(loc.uploadedBytes, rem.uploadedBytes),
        downloadedBytes: Math.max(loc.downloadedBytes, rem.downloadedBytes),
        updatedAt: latest.updatedAt,
        calibratedAt: latestCal,
    };
}

/**
 * Compute used, limit, remaining bytes, and clamped percentages.
 * @param {Partial<TrafficState> | null | undefined} state
 * @param {Date} [now]
 */
export function getTrafficSummary(state, now = new Date()) {
    const norm = normalizeTrafficState(state, now);
    const remainingUploadBytes = Math.max(0, norm.uploadLimitBytes - norm.uploadedBytes);
    const remainingDownloadBytes = Math.max(0, norm.downloadLimitBytes - norm.downloadedBytes);
    const uploadPct = Math.min(100, Math.max(0, (norm.uploadedBytes / norm.uploadLimitBytes) * 100));
    const downloadPct = Math.min(100, Math.max(0, (norm.downloadedBytes / norm.downloadLimitBytes) * 100));
    return {
        ...norm,
        remainingUploadBytes,
        remainingDownloadBytes,
        uploadPct,
        downloadPct,
    };
}

/**
 * Format traffic quota sizes matching Jianguoyun's dashboard style (`25.12 MB`, `1.00 GB`).
 * @param {number} bytes
 * @returns {string}
 */
export function formatTrafficSize(bytes) {
    const n = Math.max(0, Number(bytes || 0));
    if (n >= GIB) return `${(n / GIB).toFixed(2)} GB`;
    return `${(n / MIB).toFixed(2)} MB`;
}
