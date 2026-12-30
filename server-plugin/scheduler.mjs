/**
 * Lightweight zero-dependency cross-platform daily scheduler.
 * Works identically on Windows, macOS, Linux, Docker, and Termux.
 * Uses local system timezone and guards against 32-bit timer overflow, sleep/wake drift, and overlapping runs.
 */

const MAX_TIMEOUT_MS = 2_147_000_000; // ~24.8 days

/**
 * Parse "HH:mm" into { hour, minute }. Defaults to 05:00 if invalid.
 * @param {string} timeStr
 * @returns {{ hour: number, minute: number }}
 */
export function parseTimeOfDay(timeStr) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(timeStr || '').trim());
    if (!m) return { hour: 5, minute: 0 };
    const hour = Math.max(0, Math.min(23, Number(m[1])));
    const minute = Math.max(0, Math.min(59, Number(m[2])));
    return { hour, minute };
}

/**
 * Compute the next wall-clock Date strictly after `now` for the given local HH:mm.
 * @param {string} timeStr
 * @param {Date} [now]
 * @returns {Date}
 */
export function computeNextRun(timeStr, now = new Date()) {
    const { hour, minute } = parseTimeOfDay(timeStr);
    const next = new Date(now.getTime());
    next.setHours(hour, minute, 0, 0);
    if (next.getTime() <= now.getTime()) {
        next.setDate(next.getDate() + 1);
    }
    return next;
}

export class DailyScheduler {
    /**
     * @param {{ enabled?: boolean, time?: string, onTick: () => Promise<any> }} opts
     */
    constructor({ enabled = false, time = '05:00', onTick }) {
        this.enabled = Boolean(enabled);
        this.time = time || '05:00';
        this.onTick = onTick;
        /** @type {NodeJS.Timeout | null} */
        this._timer = null;
        /** @type {Date | null} */
        this._nextRun = null;
        this._running = false;
    }

    /**
     * Start or reschedule the daily task.
     * @param {{ enabled?: boolean, time?: string }} [update]
     */
    configure(update = {}) {
        if (update.enabled !== undefined) this.enabled = Boolean(update.enabled);
        if (update.time !== undefined) this.time = update.time || '05:00';
        this.stop();
        if (this.enabled) {
            this._scheduleNext();
        }
    }

    /**
     * ISO string for the next scheduled execution, or null if disabled.
     * @returns {string | null}
     */
    getNextRunAt() {
        return this.enabled && this._nextRun ? this._nextRun.toISOString() : null;
    }

    /**
     * Stop any pending timer.
     */
    stop() {
        if (this._timer) {
            clearTimeout(this._timer);
            this._timer = null;
        }
        this._nextRun = null;
    }

    _scheduleNext() {
        const now = new Date();
        const target = computeNextRun(this.time, now);
        this._nextRun = target;
        const delay = Math.min(Math.max(1000, target.getTime() - now.getTime()), MAX_TIMEOUT_MS);

        this._timer = setTimeout(async () => {
            this._timer = null;
            if (!this.enabled) return;

            const wakeNow = new Date();
            if (wakeNow.getTime() + 1000 < target.getTime()) {
                // Woke early (e.g. timer clamp) — reschedule cleanly without firing.
                this._scheduleNext();
                return;
            }

            if (!this._running) {
                this._running = true;
                try {
                    await this.onTick();
                } catch (err) {
                    console.error('[st-webdav-sync] Scheduled sync failed:', err);
                } finally {
                    this._running = false;
                }
            }

            if (this.enabled) {
                this._scheduleNext();
            }
        }, delay);

        if (typeof this._timer.unref === 'function') {
            this._timer.unref();
        }
    }
}
