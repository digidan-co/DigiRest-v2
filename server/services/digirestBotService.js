const defaultDb = require('../db');

const CONFIG_KEY = 'digirestBotReminders';

const DEFAULT_STALLED_STATUSES = [
    'Pendiente',
    'Recibido',
    'En Preparación',
    'En Cocina',
    'Terminado',
    'Listo',
    'En Reparto',
    'En ruta',
];

const FINAL_ORDER_STATUSES = new Set(['entregado', 'cobrado', 'anulado', 'cancelado']);

const DEFAULT_BOT_REMINDERS_CONFIG = {
    reservationReminderEnabled: true,
    reservationLeadMinutes: 60,
    stalledOrderEnabled: true,
    stalledOrderMinutes: 30,
    stalledOrderStatuses: [...DEFAULT_STALLED_STATUSES],
    bubbleDurationSeconds: 15,
    soundEnabled: true,
    targetRoles: ['admin', 'cajero', 'supervisor'],
};

const ALLOWED_TARGET_ROLES = new Set(['admin', 'cajero', 'supervisor', 'chef', 'waiter', 'delivery']);

function normalizeBotRemindersConfig(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};

    const leadRaw = Number(src.reservationLeadMinutes);
    const reservationLeadMinutes = Number.isFinite(leadRaw)
        ? Math.max(5, Math.min(1440, Math.round(leadRaw)))
        : DEFAULT_BOT_REMINDERS_CONFIG.reservationLeadMinutes;

    const stalledRaw = Number(src.stalledOrderMinutes);
    const stalledOrderMinutes = Number.isFinite(stalledRaw)
        ? Math.max(5, Math.min(720, Math.round(stalledRaw)))
        : DEFAULT_BOT_REMINDERS_CONFIG.stalledOrderMinutes;

    const durRaw = src.bubbleDurationSeconds === undefined ? 15 : Number(src.bubbleDurationSeconds);
    const bubbleDurationSeconds = Number.isFinite(durRaw)
        ? (durRaw <= 0 ? 0 : Math.max(5, Math.min(120, Math.round(durRaw))))
        : DEFAULT_BOT_REMINDERS_CONFIG.bubbleDurationSeconds;

    let stalledOrderStatuses = DEFAULT_BOT_REMINDERS_CONFIG.stalledOrderStatuses;
    if (Array.isArray(src.stalledOrderStatuses)) {
        const cleaned = src.stalledOrderStatuses
            .map((s) => String(s || '').trim())
            .filter((s) => s && !FINAL_ORDER_STATUSES.has(s.toLowerCase()));
        if (cleaned.length > 0) {
            stalledOrderStatuses = [...new Set(cleaned)];
        }
    }

    let targetRoles = DEFAULT_BOT_REMINDERS_CONFIG.targetRoles;
    if (Array.isArray(src.targetRoles)) {
        const cleanedRoles = src.targetRoles
            .map((r) => String(r || '').trim().toLowerCase())
            .filter((r) => ALLOWED_TARGET_ROLES.has(r));
        if (cleanedRoles.length > 0) {
            targetRoles = [...new Set(cleanedRoles)];
        }
    }

    return {
        reservationReminderEnabled: src.reservationReminderEnabled !== undefined ? Boolean(src.reservationReminderEnabled) : true,
        reservationLeadMinutes,
        stalledOrderEnabled: src.stalledOrderEnabled !== undefined ? Boolean(src.stalledOrderEnabled) : true,
        stalledOrderMinutes,
        stalledOrderStatuses,
        bubbleDurationSeconds,
        soundEnabled: src.soundEnabled !== undefined ? Boolean(src.soundEnabled) : true,
        targetRoles,
    };
}

function expandTargetRooms(targetRoles = []) {
    const rooms = new Set();
    for (const r of targetRoles) {
        const role = String(r || '').trim().toLowerCase();
        if (!role) continue;
        rooms.add(role);
        if (role === 'chef') rooms.add('cocinero');
        if (role === 'waiter') rooms.add('mesero');
        if (role === 'delivery') rooms.add('repartidor');
    }
    return [...rooms];
}

function parseReservationMs(rawDate) {
    const str = String(rawDate || '').trim();
    if (!str) return null;
    // datetime-local / ISO local without timezone is interpreted in Colombia time (UTC-5)
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}$/.test(str)) {
        const normalized = `${str.replace(' ', 'T')}:00-05:00`;
        const t = new Date(normalized).getTime();
        return Number.isFinite(t) ? t : null;
    }
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}$/.test(str)) {
        const normalized = `${str.replace(' ', 'T')}-05:00`;
        const t = new Date(normalized).getTime();
        return Number.isFinite(t) ? t : null;
    }
    const t = new Date(str).getTime();
    return Number.isFinite(t) ? t : null;
}

function parseSqliteUtcMs(rawTs) {
    const str = String(rawTs || '').trim();
    if (!str) return null;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(str)) {
        const t = new Date(`${str.replace(' ', 'T')}Z`).getTime();
        return Number.isFinite(t) ? t : null;
    }
    const t = new Date(str).getTime();
    return Number.isFinite(t) ? t : null;
}

function formatBogotaDateTime(ms) {
    if (!Number.isFinite(ms)) return '—';
    try {
        return new Date(ms).toLocaleString('es-CO', {
            timeZone: 'America/Bogota',
            day: '2-digit',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit',
            hour12: true,
        });
    } catch (_) {
        return new Date(ms).toISOString();
    }
}

function parseOrderItemsPreview(rawItems) {
    if (!rawItems) return [];
    let list = rawItems;
    if (typeof rawItems === 'string') {
        try { list = JSON.parse(rawItems); } catch (_) { return []; }
    }
    if (!Array.isArray(list)) return [];
    return list.slice(0, 8).map((it) => ({
        name: String(it.name || 'Producto'),
        qty: Number(it.qty || it.quantity || 1),
        price: Number(it.price || 0),
        variantName: it.variant_name || it.variantName || '',
    }));
}

function dbGet(database, sql, params = []) {
    return new Promise((resolve, reject) => {
        database.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row || null);
        });
    });
}

function dbAll(database, sql, params = []) {
    return new Promise((resolve, reject) => {
        database.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });
}

function dbRun(database, sql, params = []) {
    return new Promise((resolve, reject) => {
        database.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        });
    });
}

async function getBotRemindersConfig(database = defaultDb) {
    try {
        const row = await dbGet(database, 'SELECT value FROM config WHERE key = ?', [CONFIG_KEY]);
        if (row && row.value) {
            const parsed = JSON.parse(row.value);
            return normalizeBotRemindersConfig(parsed);
        }
    } catch (_) {}
    return { ...DEFAULT_BOT_REMINDERS_CONFIG };
}

async function saveBotRemindersConfig(nextRaw, database = defaultDb) {
    const clean = normalizeBotRemindersConfig(nextRaw);
    await dbRun(
        database,
        `INSERT INTO config (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [CONFIG_KEY, JSON.stringify(clean)]
    );
    return clean;
}

async function markReminderSent(database, reminderKey, kind, refId) {
    const res = await dbRun(
        database,
        `INSERT OR IGNORE INTO bot_reminders_log (reminder_key, kind, ref_id) VALUES (?, ?, ?)`,
        [reminderKey, kind, String(refId || '')]
    );
    return Number(res?.changes || 0) > 0;
}

function emitReminderToRooms(io, targetRoles, payload) {
    if (!io) return;
    const rooms = expandTargetRooms(targetRoles);
    if (rooms.length === 0) return;
    let emitter = io;
    for (const rm of rooms) {
        emitter = emitter.to(rm);
    }
    emitter.emit('digirest_bot_reminder', payload);
}

async function evaluateBotReminders({ io = null, nowMs = Date.now(), database = defaultDb } = {}) {
    const cfg = await getBotRemindersConfig(database);
    const emitted = [];

    if (cfg.reservationReminderEnabled) {
        const rows = await dbAll(
            database,
            `SELECT id, client_name, phone, table_num, pax, observation, reservation_date, status
             FROM reservations
             WHERE COALESCE(LOWER(status), 'confirmed') NOT IN ('anulada', 'cancelada', 'completada', 'finalizada')`
        );

        for (const r of rows) {
            const resMs = parseReservationMs(r.reservation_date);
            if (!resMs) continue;
            const diffMin = Math.round((resMs - nowMs) / 60000);
            if (diffMin >= -5 && diffMin <= cfg.reservationLeadMinutes) {
                const key = `res:${r.id}:${r.reservation_date}`;
                const inserted = await markReminderSent(database, key, 'reservation', r.id);
                if (!inserted) continue;

                const timeLabel = diffMin > 0
                    ? `En ${diffMin} min`
                    : (diffMin === 0 ? '¡Ahora mismo!' : `Hace ${Math.abs(diffMin)} min`);

                const payload = {
                    id: key,
                    kind: 'reservation',
                    title: 'Recordatorio de Reserva',
                    message: `${r.client_name} · ${r.pax || 1} pers.${r.table_num ? ` · Mesa ${r.table_num}` : ''} (${timeLabel})`,
                    badge: timeLabel,
                    durationSeconds: cfg.bubbleDurationSeconds,
                    soundEnabled: cfg.soundEnabled,
                    createdAt: new Date(nowMs).toISOString(),
                    details: {
                        reservationId: r.id,
                        clientName: r.client_name || 'Cliente',
                        phone: r.phone || '',
                        tableNum: r.table_num || '',
                        pax: Number(r.pax || 1),
                        observation: r.observation || '',
                        status: r.status || 'confirmada',
                        reservationDateRaw: r.reservation_date,
                        reservationDateFormatted: formatBogotaDateTime(resMs),
                        minutesRemaining: diffMin,
                    },
                };
                emitReminderToRooms(io, cfg.targetRoles, payload);
                emitted.push(payload);
            }
        }
    }

    if (cfg.stalledOrderEnabled) {
        const watchedStatuses = new Set(cfg.stalledOrderStatuses.map((s) => s.toLowerCase()));
        const orders = await dbAll(
            database,
            `SELECT id, client, phone, address, delivery_zone, type, status, tableNum, total, items, notes, timestamp, status_updated_at
             FROM orders
             WHERE LOWER(COALESCE(status, '')) NOT IN ('entregado', 'cobrado', 'anulado', 'cancelado')
               AND date(COALESCE(timestamp, CURRENT_TIMESTAMP), '-5 hours') >= date('now', '-2 days', '-5 hours')`
        );

        for (const ord of orders) {
            const stLower = String(ord.status || '').trim().toLowerCase();
            if (!watchedStatuses.has(stLower)) continue;

            const refTs = ord.status_updated_at || ord.timestamp;
            const refMs = parseSqliteUtcMs(refTs);
            if (!refMs) continue;

            const elapsedMin = Math.floor((nowMs - refMs) / 60000);
            if (elapsedMin >= cfg.stalledOrderMinutes) {
                const key = `order:${ord.id}:${ord.status}:${refTs}`;
                const inserted = await markReminderSent(database, key, 'stalled_order', ord.id);
                if (!inserted) continue;

                const isLocalOrder = String(ord.type || '').toLowerCase() === 'local' || Boolean(ord.tableNum && String(ord.tableNum).trim());
                const rawClient = String(ord.client || '').trim();
                const isGenericClient = !rawClient || ['cliente', 'cliente final', 'consumidor final'].includes(rawClient.toLowerCase());
                const mesaLabel = ord.tableNum && String(ord.tableNum).trim()
                    ? `Mesa ${String(ord.tableNum).trim()}`
                    : '';
                const displayTarget = (isLocalOrder && mesaLabel && isGenericClient)
                    ? mesaLabel
                    : (rawClient || mesaLabel || 'Cliente');

                const payload = {
                    id: key,
                    kind: 'stalled_order',
                    title: `Pedido #${ord.id} sin movimiento`,
                    message: `Lleva ${elapsedMin} min en "${ord.status}" · ${displayTarget}`,
                    badge: `${elapsedMin} min`,
                    durationSeconds: cfg.bubbleDurationSeconds,
                    soundEnabled: cfg.soundEnabled,
                    createdAt: new Date(nowMs).toISOString(),
                    details: {
                        orderId: ord.id,
                        clientName: displayTarget,
                        phone: ord.phone || '',
                        type: ord.type || 'Local',
                        status: ord.status,
                        tableNum: ord.tableNum || '',
                        address: ord.address || '',
                        deliveryZone: ord.delivery_zone || '',
                        total: Number(ord.total || 0),
                        notes: ord.notes || '',
                        elapsedMinutes: elapsedMin,
                        statusUpdatedAtFormatted: formatBogotaDateTime(refMs),
                        items: parseOrderItemsPreview(ord.items),
                    },
                };
                emitReminderToRooms(io, cfg.targetRoles, payload);
                emitted.push(payload);
            }
        }
    }

    // Cleanup old reminder keys (> 7 days) so table stays compact
    await dbRun(
        database,
        `DELETE FROM bot_reminders_log WHERE datetime(created_at) < datetime('now', '-7 days')`
    ).catch(() => {});

    return emitted;
}

let _botTimer = null;
let _botBootTimer = null;

function startDigiRestBotScheduler(io = null) {
    if (_botTimer) return _botTimer;
    _botBootTimer = setTimeout(() => {
        evaluateBotReminders({ io }).catch((err) => {
            console.warn('⚠️ [DigiRest Bot] Error en evaluación inicial:', err.message);
        });
    }, 15 * 1000).unref();

    _botTimer = setInterval(() => {
        evaluateBotReminders({ io }).catch((err) => {
            console.warn('⚠️ [DigiRest Bot] Error en scheduler:', err.message);
        });
    }, 60 * 1000).unref();

    return _botTimer;
}

module.exports = {
    CONFIG_KEY,
    DEFAULT_STALLED_STATUSES,
    DEFAULT_BOT_REMINDERS_CONFIG,
    normalizeBotRemindersConfig,
    expandTargetRooms,
    parseReservationMs,
    parseSqliteUtcMs,
    getBotRemindersConfig,
    saveBotRemindersConfig,
    emitReminderToRooms,
    evaluateBotReminders,
    startDigiRestBotScheduler,
};
