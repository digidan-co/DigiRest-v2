const express = require('express');
const {
    normalizePushRole,
    getVapidPublicKey,
    isValidPushEndpoint,
    upsertPushSubscription,
    removePushSubscription,
    clearPendingBadge,
    getUserPushStatus,
    sendTestPushToUser,
} = require('../services/pushService');

const ROLE_FORBIDDEN_MSG = 'Las notificaciones push solo están disponibles para Admin, Supervisor, Cajero y Domiciliario.';

module.exports = function createPushRouter(verifyToken) {
    const router = express.Router();
    router.use(verifyToken);

    router.get('/vapid-public-key', async (req, res) => {
        try {
            const userRole = normalizePushRole(req.user?.role);
            if (!userRole) return res.status(403).json({ error: ROLE_FORBIDDEN_MSG });
            const publicKey = await getVapidPublicKey();
            return res.json({ ok: true, publicKey });
        } catch (err) {
            return res.status(500).json({ error: err?.message || 'No se pudo obtener la clave VAPID.' });
        }
    });

    router.get('/status', async (req, res) => {
        try {
            const userRole = normalizePushRole(req.user?.role);
            if (!userRole) {
                return res.json({ ok: true, data: { subscribedCount: 0, hasEndpoint: false, allowed: false } });
            }
            const userId = req.user?.id || req.user?.username || 'admin';
            const endpoint = req.query.endpoint ? String(req.query.endpoint) : null;
            const data = await getUserPushStatus(userId, userRole, endpoint);
            return res.json({ ok: true, data: { ...data, allowed: true, role: userRole } });
        } catch {
            return res.status(500).json({ error: 'Error consultando estado push.' });
        }
    });

    router.post('/subscribe', async (req, res) => {
        try {
            const userRole = normalizePushRole(req.user?.role);
            if (!userRole) return res.status(403).json({ error: ROLE_FORBIDDEN_MSG });
            const userId = req.user?.id || req.user?.username || 'admin';
            const endpoint = String(req.body?.endpoint || '').trim();
            const p256dh = String(req.body?.keys?.p256dh || '').trim();
            const auth = String(req.body?.keys?.auth || '').trim();

            if (!isValidPushEndpoint(endpoint)) {
                return res.status(400).json({ error: 'Endpoint de suscripción push inválido.' });
            }
            if (!p256dh || !auth || p256dh.length > 512 || auth.length > 256) {
                return res.status(400).json({ error: 'Claves de cifrado push inválidas.' });
            }

            await upsertPushSubscription({
                userId,
                userRole,
                endpoint,
                p256dh,
                auth,
                userAgent: req.headers['user-agent'] || null,
            });
            const data = await getUserPushStatus(userId, userRole, endpoint);
            return res.json({ ok: true, data: { ...data, allowed: true, role: userRole } });
        } catch (err) {
            return res.status(500).json({ error: err?.message || 'No se pudo registrar suscripción push.' });
        }
    });

    router.post('/unsubscribe', async (req, res) => {
        try {
            const endpoint = String(req.body?.endpoint || '').trim();
            if (!isValidPushEndpoint(endpoint)) {
                return res.status(400).json({ error: 'Endpoint inválido.' });
            }
            await removePushSubscription(endpoint);
            return res.json({ ok: true });
        } catch {
            return res.status(500).json({ error: 'No se pudo desactivar la suscripción.' });
        }
    });

    router.post('/clear-badge', async (req, res) => {
        try {
            const userId = req.user?.id || req.user?.username || 'admin';
            const endpoint = req.body?.endpoint ? String(req.body.endpoint).trim() : null;
            await clearPendingBadge({ userId, endpoint });
            return res.json({ ok: true });
        } catch {
            return res.status(500).json({ error: 'No se pudo limpiar el badge.' });
        }
    });

    router.post('/test', async (req, res) => {
        try {
            const userRole = normalizePushRole(req.user?.role);
            if (!userRole) return res.status(403).json({ error: ROLE_FORBIDDEN_MSG });
            const userId = req.user?.id || req.user?.username || 'admin';
            const status = await getUserPushStatus(userId, userRole);
            if (status.subscribedCount === 0) {
                return res.status(400).json({ error: 'Este usuario no tiene dispositivos suscritos todavía.' });
            }
            const data = await sendTestPushToUser(userId, userRole);
            return res.json({ ok: true, data });
        } catch (err) {
            return res.status(500).json({ error: err?.message || 'Error enviando notificación de prueba.' });
        }
    });

    return router;
};
