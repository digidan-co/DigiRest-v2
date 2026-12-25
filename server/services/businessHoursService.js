const db = require('../db');

const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const SHORT_WEEKDAY_TO_INDEX = {
    sun: 0,
    mon: 1,
    tue: 2,
    wed: 3,
    thu: 4,
    fri: 5,
    sat: 6,
};

function getBogotaClock(now = new Date()) {
    const fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: 'America/Bogota',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    });
    const parts = Object.fromEntries(fmt.formatToParts(now).map((p) => [p.type, p.value]));
    const shortDay = String(parts.weekday || '').toLowerCase().slice(0, 3);
    const dayIndex = SHORT_WEEKDAY_TO_INDEX[shortDay] ?? 1;
    const prevDayIndex = (dayIndex + 6) % 7;
    const hour = Number(parts.hour === '24' ? 0 : parts.hour);
    const minute = Number(parts.minute || 0);
    return {
        dayKey: DAY_KEYS[dayIndex],
        prevDayKey: DAY_KEYS[prevDayIndex],
        minutesOfDay: hour * 60 + minute,
    };
}

function parseHhMm(str) {
    const match = /^(\d{1,2}):(\d{2})$/.exec(String(str || '').trim());
    if (!match) return null;
    const h = Number(match[1]);
    const m = Number(match[2]);
    if (h < 0 || h > 23 || m < 0 || m > 59) return null;
    return h * 60 + m;
}

/**
 * Evaluates whether the restaurant should be open according to weekly businessHours
 * in America/Bogota timezone, properly handling overnight shifts (e.g. 17:00 -> 02:00).
 * Returns `true`, `false`, or `null` if no usable schedule is configured.
 */
function isWithinWeeklySchedule(businessHours, now = new Date()) {
    if (!businessHours || typeof businessHours !== 'object') return null;

    const configuredDays = DAY_KEYS.filter(
        (key) => businessHours[key] && typeof businessHours[key] === 'object'
    );
    if (configuredDays.length === 0) return null;

    const { dayKey, prevDayKey, minutesOfDay } = getBogotaClock(now);

    // 1. Check overnight spillover from yesterday (e.g. Friday 17:00 -> 02:00 checked at Saturday 01:15)
    const yesterday = businessHours[prevDayKey];
    if (yesterday && yesterday.active !== false) {
        const yOpen = parseHhMm(yesterday.open);
        const yClose = parseHhMm(yesterday.close);
        if (yOpen !== null && yClose !== null && yClose < yOpen && minutesOfDay < yClose) {
            return true;
        }
    }

    // 2. Check today's schedule
    const today = businessHours[dayKey];
    if (!today || typeof today !== 'object') return false;
    if (today.active === false) return false;

    const openMin = parseHhMm(today.open);
    const closeMin = parseHhMm(today.close);
    if (openMin === null || closeMin === null) return false;

    if (openMin === closeMin) return true; // 24-hour day when active
    if (closeMin > openMin) {
        return minutesOfDay >= openMin && minutesOfDay < closeMin;
    }
    // Overnight closing starting today
    return minutesOfDay >= openMin;
}

/**
 * If autoScheduleStatus is enabled on the config object, returns a copy with `isOpen`
 * updated to match the current weekly schedule. Otherwise returns the object unchanged.
 */
function applyAutoScheduleToConfig(dataRestaurant, now = new Date()) {
    if (!dataRestaurant || typeof dataRestaurant !== 'object') return dataRestaurant;
    if (!dataRestaurant.autoScheduleStatus) return dataRestaurant;

    const shouldBeOpen = isWithinWeeklySchedule(dataRestaurant.businessHours, now);
    if (shouldBeOpen === null) return dataRestaurant;

    return {
        ...dataRestaurant,
        isOpen: shouldBeOpen,
    };
}

function runAutoScheduleCheck(io) {
    db.get("SELECT value FROM config WHERE key = 'dataRestaurant'", [], (err, row) => {
        if (err || !row || !row.value) return;

        let data;
        try {
            data = JSON.parse(row.value);
        } catch (_) {
            return;
        }

        if (!data || data.autoScheduleStatus !== true) return;

        const shouldBeOpen = isWithinWeeklySchedule(data.businessHours, new Date());
        if (shouldBeOpen === null) return;

        const currentlyOpen = data.isOpen !== false;
        if (currentlyOpen === shouldBeOpen) return;

        const updated = { ...data, isOpen: shouldBeOpen };
        db.run(
            `INSERT INTO config (key, value) VALUES ('dataRestaurant', ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
            [JSON.stringify(updated)],
            (saveErr) => {
                if (saveErr) {
                    console.error('❌ [AUTO-SCHEDULE] Error actualizando estado del restaurante:', saveErr.message);
                    return;
                }
                console.log(`🕒 [AUTO-SCHEDULE] Estado del restaurante actualizado automáticamente a: ${shouldBeOpen ? 'ABIERTO' : 'CERRADO'}`);
                if (io) {
                    io.emit('config_updated', { key: 'dataRestaurant', value: updated });
                }
            }
        );
    });
}

let schedulerInterval = null;

function startBusinessHoursScheduler(io) {
    if (schedulerInterval) return;

    // Initial check shortly after startup so restarts reflect the active schedule
    setTimeout(() => runAutoScheduleCheck(io), 2000).unref();

    // Check every 30 seconds
    schedulerInterval = setInterval(() => runAutoScheduleCheck(io), 30 * 1000);
    if (schedulerInterval.unref) schedulerInterval.unref();
}

module.exports = {
    isWithinWeeklySchedule,
    applyAutoScheduleToConfig,
    runAutoScheduleCheck,
    startBusinessHoursScheduler,
};
