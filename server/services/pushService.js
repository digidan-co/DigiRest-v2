const webpush = require('web-push');
const db = require('../db');
const { encryptSecret, decryptSecret } = require('../utils/cryptoHelper');

function runAsync(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.run(sql, params, function (err) {
            if (err) reject(err);
            else resolve(this);
        });
    });
}

function getAsync(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.get(sql, params, (err, row) => {
            if (err) reject(err);
            else resolve(row);
        });
    });
}

function allAsync(sql, params = []) {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });
}

let vapidConfigured = false;
let cachedPublicKey = '';

const MANAGEMENT_PUSH_ROLES = ['admin', 'supervisor', 'cajero'];
const DELIVERY_PUSH_ROLES = ['delivery', 'repartidor'];

function normalizePushRole(rawRole) {
    const clean = String(rawRole || '').trim().toLowerCase();
    if (clean === 'admin' || clean === 'supervisor' || clean === 'cajero') return clean;
    if (clean === 'delivery' || clean === 'repartidor') return 'delivery';
    return null;
}

function expandRoleList(roles) {
    const set = new Set();
    for (const r of Array.isArray(roles) ? roles : [roles]) {
        const norm = normalizePushRole(r);
        if (!norm) continue;
        set.add(norm);
        if (norm === 'delivery') set.add('repartidor');
    }
    return Array.from(set);
}

function formatCopSimple(value) {
    const num = Math.round(Number(value) || 0);
    if (num <= 0) return '';
    return `$${num.toLocaleString('es-CO')}`;
}

async function ensureVapidConfig() {
    const envPub = String(process.env.VAPID_PUBLIC_KEY || '').trim();
    const envPriv = String(process.env.VAPID_PRIVATE_KEY || '').trim();
    const envSub = String(process.env.VAPID_SUBJECT || 'mailto:soporte@digidan.co').trim();

    let publicKey = envPub;
    let privateKey = envPriv;
    let subject = envSub;

    if (!publicKey || !privateKey) {
        const existing = await getAsync(
            'SELECT id, public_key, private_key_enc, subject FROM push_config WHERE id = 1'
        );
        const decryptedPriv = existing ? decryptSecret(existing.private_key_enc) : null;
        if (existing && existing.public_key && decryptedPriv) {
            publicKey = existing.public_key;
            privateKey = decryptedPriv;
            subject = existing.subject || envSub;
        } else {
            const keys = webpush.generateVAPIDKeys();
            publicKey = keys.publicKey;
            privateKey = keys.privateKey;
            subject = envSub;
            const encPriv = encryptSecret(privateKey);
            if (!encPriv) throw new Error('No se pudo cifrar la clave privada VAPID.');
            await runAsync(
                `INSERT INTO push_config (id, public_key, private_key_enc, subject, updated_at)
                 VALUES (1, ?, ?, ?, ?)
                 ON CONFLICT(id) DO UPDATE SET
                   public_key = excluded.public_key,
                   private_key_enc = excluded.private_key_enc,
                   subject = excluded.subject,
                   updated_at = excluded.updated_at`,
                [publicKey, encPriv, subject, Date.now()]
            );
        }
    }

    if (!vapidConfigured || cachedPublicKey !== publicKey) {
        webpush.setVapidDetails(subject, publicKey, privateKey);
        vapidConfigured = true;
        cachedPublicKey = publicKey;
    }

    return { publicKey, privateKey, subject };
}

async function getVapidPublicKey() {
    const cfg = await ensureVapidConfig();
    return cfg.publicKey;
}

function isValidPushEndpoint(rawUrl) {
    const input = String(rawUrl || '').trim();
    if (!input || input.length > 2048) return false;
    let parsed;
    try {
        parsed = new URL(input);
    } catch {
        return false;
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    if (
        !host ||
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.)/.test(host)
    ) {
        return false;
    }
    return true;
}

async function upsertPushSubscription({ userId, userRole, endpoint, p256dh, auth, userAgent }) {
    const now = Date.now();
    const role = normalizePushRole(userRole) || 'admin';
    await runAsync(
        `INSERT INTO push_subscriptions (user_id, user_role, endpoint, p256dh, auth, user_agent, pending_badge_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET
           user_id = excluded.user_id,
           user_role = excluded.user_role,
           p256dh = excluded.p256dh,
           auth = excluded.auth,
           user_agent = excluded.user_agent,
           pending_badge_count = 0,
           updated_at = excluded.updated_at`,
        [String(userId), role, endpoint, p256dh, auth, userAgent ? String(userAgent).slice(0, 300) : null, now, now]
    );
}

async function removePushSubscription(endpoint) {
    await runAsync('DELETE FROM push_subscriptions WHERE endpoint = ?', [endpoint]);
}

async function clearPendingBadge({ userId, endpoint }) {
    const now = Date.now();
    if (endpoint && isValidPushEndpoint(endpoint)) {
        await runAsync(
            'UPDATE push_subscriptions SET pending_badge_count = 0, updated_at = ? WHERE endpoint = ? AND user_id = ?',
            [now, endpoint, String(userId)]
        );
        return;
    }
    await runAsync(
        'UPDATE push_subscriptions SET pending_badge_count = 0, updated_at = ? WHERE user_id = ?',
        [now, String(userId)]
    );
}

async function getUserPushStatus(userId, userRole, endpoint) {
    const roleList = expandRoleList(userRole);
    if (!roleList.length) {
        return { subscribedCount: 0, hasEndpoint: false };
    }
    const placeholders = roleList.map(() => '?').join(', ');
    const row = await getAsync(
        `SELECT COUNT(*) AS cnt FROM push_subscriptions
         WHERE user_id = ? AND LOWER(COALESCE(user_role, 'admin')) IN (${placeholders})`,
        [String(userId), ...roleList]
    );
    let hasEndpoint = false;
    if (endpoint) {
        const found = await getAsync(
            `SELECT id FROM push_subscriptions
             WHERE user_id = ? AND endpoint = ? AND LOWER(COALESCE(user_role, 'admin')) IN (${placeholders})`,
            [String(userId), endpoint, ...roleList]
        );
        hasEndpoint = Boolean(found);
    }
    return { subscribedCount: Number(row?.cnt || 0), hasEndpoint };
}

async function deliverToSubscriptions(subs, payloadBuilder) {
    if (!subs.length) return { sent: 0, failed: 0, removed: 0 };
    await ensureVapidConfig();

    let sent = 0;
    let failed = 0;
    let removed = 0;

    await Promise.all(
        subs.map(async (sub) => {
            const payloadObj = payloadBuilder(sub);
            try {
                await webpush.sendNotification(
                    { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
                    JSON.stringify(payloadObj),
                    { TTL: 60 * 60 * 24, urgency: payloadObj.urgent === false ? 'normal' : 'high' }
                );
                sent += 1;
            } catch (err) {
                const statusCode = Number(err?.statusCode || 0);
                if (statusCode === 404 || statusCode === 410) {
                    await runAsync('DELETE FROM push_subscriptions WHERE id = ?', [sub.id]).catch(() => {});
                    removed += 1;
                } else {
                    failed += 1;
                    console.warn('[DigiRest Push] Error enviando notificación:', statusCode || err?.message || err);
                }
            }
        })
    );

    return { sent, failed, removed };
}

async function sendPushToRoles({ roles, title, body, url = '/', tag = '', urgent = true }) {
    const roleList = expandRoleList(roles);
    if (!roleList.length) return { sent: 0, failed: 0, removed: 0 };

    const placeholders = roleList.map(() => '?').join(', ');
    const existing = await allAsync(
        `SELECT id FROM push_subscriptions WHERE LOWER(COALESCE(user_role, 'admin')) IN (${placeholders})`,
        roleList
    );
    if (!existing.length) return { sent: 0, failed: 0, removed: 0 };

    await runAsync(
        `UPDATE push_subscriptions SET pending_badge_count = pending_badge_count + 1, updated_at = ?
         WHERE LOWER(COALESCE(user_role, 'admin')) IN (${placeholders})`,
        [Date.now(), ...roleList]
    );
    const updated = await allAsync(
        `SELECT * FROM push_subscriptions WHERE LOWER(COALESCE(user_role, 'admin')) IN (${placeholders})`,
        roleList
    );

    return deliverToSubscriptions(updated, (sub) => ({
        title: String(title || 'DigiRest').slice(0, 80),
        body: String(body || 'Tienes una nueva notificación.').slice(0, 180),
        url,
        tag: tag || `digirest-alert-${Date.now()}`,
        badgeCount: Math.max(1, Number(sub.pending_badge_count || 1)),
        urgent: urgent !== false,
    }));
}

async function sendPushToAllSubscribers({ title, body, url = '/', tag = '', urgent = true }) {
    return sendPushToRoles({
        roles: MANAGEMENT_PUSH_ROLES,
        title,
        body: body || 'Tienes un nuevo mensaje en WhatsApp.',
        url,
        tag,
        urgent,
    });
}

async function notifyIncomingOrderPush(order) {
    if (!order || !order.id) return { sent: 0, failed: 0, removed: 0 };
    const typeLabel = String(order.type || 'General').trim();
    const isLocal = typeLabel.toLowerCase() === 'local';
    const rawTable = order.table ?? order.tableNum;
    const tableLabel = rawTable ? ` · Mesa ${rawTable}` : '';
    const title = isLocal
        ? `Pedido Local #${order.id}${tableLabel}`
        : `Pedido ${typeLabel || 'General'} #${order.id}`;

    const client = String(order.client || 'Cliente').trim();
    const zone = order.delivery_zone ? ` · ${String(order.delivery_zone).trim()}` : '';
    const totalStr = formatCopSimple(order.total);
    const totalPart = totalStr ? ` · ${totalStr}` : '';
    const body = `${client}${zone}${totalPart}`;

    return sendPushToRoles({
        roles: MANAGEMENT_PUSH_ROLES,
        title,
        body,
        url: '/',
        tag: `digirest-order-${order.id}`,
        urgent: true,
    });
}

async function notifyDeliveryOrderReadyPush(order) {
    if (!order || !order.id) return { sent: 0, failed: 0, removed: 0 };
    if (String(order.type || '').trim().toLowerCase() !== 'domicilio') {
        return { sent: 0, failed: 0, removed: 0 };
    }

    const title = `Domicilio listo #${order.id}`;
    const client = String(order.client || 'Cliente').trim();
    const zone = order.delivery_zone ? ` · ${String(order.delivery_zone).trim()}` : '';
    const address = order.address && order.address !== 'N/A' ? ` — ${String(order.address).trim()}` : '';
    const body = `${client}${zone}${address}`;

    return sendPushToRoles({
        roles: DELIVERY_PUSH_ROLES,
        title,
        body,
        url: '/',
        tag: `digirest-delivery-ready-${order.id}`,
        urgent: true,
    });
}

async function sendTestPushToUser(userId, userRole) {
    const roleList = expandRoleList(userRole);
    if (!roleList.length) return { sent: 0, failed: 0, removed: 0 };
    const placeholders = roleList.map(() => '?').join(', ');
    const subs = await allAsync(
        `SELECT * FROM push_subscriptions
         WHERE user_id = ? AND LOWER(COALESCE(user_role, 'admin')) IN (${placeholders})`,
        [String(userId), ...roleList]
    );
    if (!subs.length) return { sent: 0, failed: 0, removed: 0 };

    const isDelivery = normalizePushRole(userRole) === 'delivery';
    return deliverToSubscriptions(subs, (sub) => ({
        title: isDelivery ? 'DigiRest · Alertas de Domicilios' : 'DigiRest · Alertas de Pedidos',
        body: isDelivery
            ? 'Te avisaremos cuando un pedido a domicilio pase a estado Terminado.'
            : 'Las notificaciones de pedidos entrantes y el badge en el ícono están activos.',
        url: '/',
        tag: 'digirest-push-test',
        badgeCount: Math.max(1, Number(sub.pending_badge_count || 0) + 1),
        urgent: true,
    }));
}

module.exports = {
    MANAGEMENT_PUSH_ROLES,
    DELIVERY_PUSH_ROLES,
    normalizePushRole,
    ensureVapidConfig,
    getVapidPublicKey,
    isValidPushEndpoint,
    upsertPushSubscription,
    removePushSubscription,
    clearPendingBadge,
    getUserPushStatus,
    sendPushToRoles,
    sendPushToAllSubscribers,
    notifyIncomingOrderPush,
    notifyDeliveryOrderReadyPush,
    sendTestPushToUser,
};
