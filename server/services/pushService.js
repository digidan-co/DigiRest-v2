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

async function upsertPushSubscription({ userId, endpoint, p256dh, auth, userAgent }) {
    const now = Date.now();
    await runAsync(
        `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, user_agent, pending_badge_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET
           user_id = excluded.user_id,
           p256dh = excluded.p256dh,
           auth = excluded.auth,
           user_agent = excluded.user_agent,
           updated_at = excluded.updated_at`,
        [String(userId), endpoint, p256dh, auth, userAgent ? String(userAgent).slice(0, 300) : null, now, now]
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

async function getUserPushStatus(userId, endpoint) {
    const row = await getAsync(
        'SELECT COUNT(*) AS cnt FROM push_subscriptions WHERE user_id = ?',
        [String(userId)]
    );
    let hasEndpoint = false;
    if (endpoint) {
        const found = await getAsync(
            'SELECT id FROM push_subscriptions WHERE user_id = ? AND endpoint = ?',
            [String(userId), endpoint]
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
                    { TTL: 60 * 60 * 24, urgency: payloadObj.urgent ? 'high' : 'normal' }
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

async function sendPushToAllSubscribers({ title, body, url = '/', tag = 'digirest-wa-msg', urgent = false }) {
    const existing = await allAsync('SELECT * FROM push_subscriptions');
    if (!existing.length) return { sent: 0, failed: 0, removed: 0 };

    await runAsync(
        'UPDATE push_subscriptions SET pending_badge_count = pending_badge_count + 1, updated_at = ?',
        [Date.now()]
    );
    const updated = await allAsync('SELECT * FROM push_subscriptions');

    return deliverToSubscriptions(updated, (sub) => ({
        title: String(title || 'DigiRest').slice(0, 80),
        body: String(body || 'Tienes un nuevo mensaje en WhatsApp.').slice(0, 180),
        url,
        tag,
        badgeCount: Math.max(1, Number(sub.pending_badge_count || 1)),
        urgent: Boolean(urgent),
    }));
}

async function sendTestPushToUser(userId) {
    const subs = await allAsync('SELECT * FROM push_subscriptions WHERE user_id = ?', [String(userId)]);
    if (!subs.length) return { sent: 0, failed: 0, removed: 0 };

    return deliverToSubscriptions(subs, (sub) => ({
        title: 'DigiRest · Prueba de alertas',
        body: 'Las notificaciones y el badge en el ícono de inicio están activos.',
        url: '/',
        tag: 'digirest-push-test',
        badgeCount: Math.max(1, Number(sub.pending_badge_count || 0) + 1),
        urgent: true,
    }));
}

module.exports = {
    ensureVapidConfig,
    getVapidPublicKey,
    isValidPushEndpoint,
    upsertPushSubscription,
    removePushSubscription,
    clearPendingBadge,
    getUserPushStatus,
    sendPushToAllSubscribers,
    sendTestPushToUser,
};
